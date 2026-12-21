import { describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { type Socket, createConnection, createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";

import { DOCKER_TLS_FIXTURES, writeDockerTlsFiles } from "@lando/container-runtime/testing/docker-tls-engine";
import { makeDockerApiClient, makeRuntimeProvider, resolveDockerHost } from "@lando/provider-docker";
import { Cause, Effect, Exit, Option, Result, Stream } from "effect";

import { liveDockerEndpoint } from "./support/live-endpoint.ts";

const dockerSocket = process.env.LANDO_TEST_DOCKER_SOCKET?.replace(/^unix:\/\//u, "");
const api = dockerSocket?.startsWith("/") ? makeDockerApiClient(liveDockerEndpoint(dockerSocket)) : undefined;
const live = api !== undefined && Exit.isSuccess(await Effect.runPromiseExit(api.info));
const skip = live ? "" : " (SKIP: answering LANDO_TEST_DOCKER_SOCKET required)";
const loopback = "127.0.0.1";
const nonLoopback = Object.values(networkInterfaces())
  .flatMap((interfaces) => interfaces ?? [])
  .find(({ family, internal }) => family === "IPv4" && !internal)?.address;

type ProxyOptions = { readonly host: string; readonly tls?: true };
type EngineProxy = {
  readonly address: string;
  readonly clientNames: readonly string[];
  readonly forwardedBytes: () => number;
};

const withEngineProxy = async (
  { host, tls }: ProxyOptions,
  run: (proxy: EngineProxy) => Promise<void>,
): Promise<void> => {
  assert(dockerSocket !== undefined);
  const sockets = new Set<Socket>();
  const upstreams = new Set<Socket>();
  const clientNames: string[] = [];
  let closedUpstreamBytes = 0;
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };
  const forward = (client: Socket) => {
    // The non-loopback listener must not expose the engine to other hosts.
    if (client.remoteAddress !== host) {
      client.destroy();
      return;
    }
    track(client);
    const engine = createConnection({ path: dockerSocket });
    track(engine);
    upstreams.add(engine);
    engine.once("close", () => {
      closedUpstreamBytes += engine.bytesWritten;
      upstreams.delete(engine);
      if (!engine.readableEnded) client.destroy();
    });
    client.once("close", () => engine.destroy());
    client.on("error", () => engine.destroy());
    engine.on("error", () => client.destroy());
    client.pipe(engine).pipe(client);
  };
  const server = tls
    ? createTlsServer(
        {
          ca: DOCKER_TLS_FIXTURES.engineCa,
          cert: DOCKER_TLS_FIXTURES.engineCertificate,
          key: DOCKER_TLS_FIXTURES.engineKey,
          requestCert: true,
          rejectUnauthorized: true,
        },
        (client) => {
          const name = client.getPeerCertificate().subject?.CN;
          if (typeof name === "string") clientNames.push(name);
          forward(client);
        },
      )
    : createServer(forward);
  server.on("connection", track);
  await once(server.listen(0, host), "listening");
  try {
    const address = server.address();
    assert(address !== null && typeof address === "object");
    await run({
      address: `${host}:${address.port}`,
      clientNames,
      forwardedBytes: () =>
        closedUpstreamBytes + [...upstreams].reduce((total, socket) => total + socket.bytesWritten, 0),
    });
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error))),
    );
  }
};

const platform = process.platform === "darwin" ? "darwin" : "linux";
const providerFor = (env: Readonly<Record<string, string>>) =>
  Effect.runPromise(makeRuntimeProvider({ platform, env }));

describe("Docker provider endpoint transports — live engine", () => {
  test.skipIf(!live)(`uses plaintext HTTP and streams on loopback without warning${skip}`, async () => {
    await withEngineProxy({ host: loopback }, async (proxy) => {
      const env = { DOCKER_HOST: `tcp://${proxy.address}` };
      const provider = await providerFor(env);
      const beforeStatus = proxy.forwardedBytes();

      expect(await Effect.runPromise(provider.getStatus)).toMatchObject({ state: "running" });
      expect(proxy.forwardedBytes()).toBeGreaterThan(beforeStatus);
      expect(provider.advisories ?? []).toEqual([]);

      // No test container is needed: stream the engine's ping response.
      const endpoint = Result.getOrThrow(resolveDockerHost({ platform, env }));
      const { stream } = makeDockerApiClient(endpoint);
      assert(stream !== undefined);
      const chunks = await Effect.runPromise(
        stream({ method: "GET", path: "/_ping" }).pipe(Stream.runCollect),
      );
      expect(Buffer.concat(chunks).toString()).toBe("OK");
    });
  });

  test.skipIf(!live || nonLoopback === undefined)(
    `reaches a non-loopback plaintext endpoint and reports exactly one advisory${skip}`,
    async () => {
      assert(nonLoopback !== undefined);
      await withEngineProxy({ host: nonLoopback }, async (proxy) => {
        const provider = await providerFor({ DOCKER_HOST: `tcp://${proxy.address}` });
        const beforeStatus = proxy.forwardedBytes();

        expect(await Effect.runPromise(provider.getStatus)).toMatchObject({ state: "running" });
        expect(proxy.forwardedBytes()).toBeGreaterThan(beforeStatus);
        expect(provider.advisories).toEqual([
          expect.objectContaining({
            code: "LANDO_DOCKER_PLAINTEXT_ENDPOINT",
            context: expect.objectContaining({ source: "DOCKER_HOST" }),
          }),
        ]);
      });
    },
  );

  test.skipIf(!live)(`authenticates to the engine with Docker's client certificate${skip}`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "lando-docker-endpoint-"));
    try {
      await withEngineProxy({ host: loopback, tls: true }, async (proxy) => {
        const provider = await providerFor({
          DOCKER_HOST: `tcp://${proxy.address}`,
          DOCKER_TLS_VERIFY: "1",
          DOCKER_CERT_PATH: writeDockerTlsFiles(directory),
        });
        const beforeStatus = proxy.forwardedBytes();

        expect(await Effect.runPromise(provider.getStatus)).toMatchObject({ state: "running" });
        expect(proxy.forwardedBytes()).toBeGreaterThan(beforeStatus);
        expect(proxy.clientNames).toContain("lando-test-client");
        expect(provider.advisories ?? []).toEqual([]);
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.skipIf(!live)(`refuses an untrusted HTTPS engine before forwarding any bytes${skip}`, async () => {
    await withEngineProxy({ host: loopback, tls: true }, async (proxy) => {
      const provider = await providerFor({ DOCKER_HOST: `https://${proxy.address}` });
      const exit = await Effect.runPromiseExit(provider.getStatus);

      assert(Exit.isFailure(exit), "Expected the untrusted engine request to fail");
      expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toMatchObject({
        _tag: "ProviderUnavailableError",
        details: { reason: "tls-server-certificate" },
      });
      expect(proxy.forwardedBytes()).toBe(0);
    });
  });
});
