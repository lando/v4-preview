import { describe, expect, test } from "bun:test";
import type { EngineHttpRequest, PodmanApiClient } from "@lando/container-runtime/engine-api";
import { containerHelperTestOptions } from "@lando/container-runtime/testing/exec-supervision";
import { withLiveDataRoot } from "@lando/container-runtime/testing/live-data-root";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import * as LandoProvider from "@lando/provider-lando";
import { bringDown, bringUp, logs, makePodmanApiClient } from "@lando/provider-lando";
import { makeMemoryLogFileAccess } from "@lando/sdk/log-follow";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  LogSource,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import type { LogChunk } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Schema, Stream } from "effect";

const providerId = ProviderId.make("lando");
const appId = AppId.make("logsapp");
const appRoot = AbsolutePath.make("/tmp/lando-logs-app");
const textEncoder = new TextEncoder();

const node: ServicePlan = makeServicePlanFixture({
  name: ServiceName.make("node"),
  type: "node",
  provider: providerId,
  artifact: { kind: "ref", ref: "node:22-alpine" },
  command: ["node", "-e", "console.log('lando logs ready'); setInterval(() => {}, 1000)"],
  mounts: [
    {
      type: "bind",
      role: "app",
      source: appRoot,
      target: PortablePath.make("/app"),
      readOnly: false,
      excludes: [],
      includes: [],
      realization: "passthrough",
    },
  ],
});

const plan: AppPlan = makeExecutableAppPlanFixture({
  id: appId,
  name: "Logs App",
  slug: "logsapp",
  root: appRoot,
  provider: providerId,
  services: { [node.name]: node },
  primaryService: undefined,
});

const frame = (stream: "stdout" | "stderr", text: string): Uint8Array => {
  const payload = textEncoder.encode(text);
  const output = new Uint8Array(8 + payload.length);
  output[0] = stream === "stdout" ? 1 : 2;
  output[4] = (payload.length >>> 24) & 0xff;
  output[5] = (payload.length >>> 16) & 0xff;
  output[6] = (payload.length >>> 8) & 0xff;
  output[7] = payload.length & 0xff;
  output.set(payload, 8);
  return output;
};

const makeFakeApi = (...chunks: ReadonlyArray<Uint8Array>) => {
  const calls: EngineHttpRequest[] = [];
  const api: PodmanApiClient = {
    info: Effect.succeed({}),
    ping: Effect.succeed(undefined),
    stream: (request) => {
      calls.push(request);
      return Stream.fromIterable(chunks);
    },
  };

  return { api, calls };
};

const FileLogSource = LogSource.members[0];

const collectLines = (chunks: Iterable<LogChunk>) => Array.from(chunks, (chunk) => chunk.line);

describe("provider-lando logs", () => {
  test("prefers injected file access over a different helper fallback", async () => {
    // Given: an injected file and a fallback API without helper request transport.
    const source = Schema.decodeUnknownSync(FileLogSource)({
      id: "file",
      path: "/app.log",
      stream: "stdout",
      strategy: "follow",
    });
    const memory = makeMemoryLogFileAccess();
    memory.writeFile(source.path, "override\n");
    const provider = await Effect.runPromise(
      LandoProvider.makeRuntimeProvider({
        platform: "linux",
        sanitizeAppliedPlan: stripHostProxyRunLando,
        podmanApi: { info: Effect.succeed({ host: { arch: "x64" } }), ping: Effect.void },
        logFileAccess: memory.access,
        resolveContainerHelper: () => Effect.die("injected access must bypass helper resolution"),
      }),
    );
    // When: the selected file source is read through the provider.
    const chunks = await Effect.runPromise(
      Stream.runCollect(
        provider.logs(
          { app: appId, service: node.name, plan },
          { follow: false, source: source.id, sources: [source] },
        ),
      ),
    );
    // Then: the override supplies the line.
    expect(collectLines(chunks)).toEqual(["override"]);
  });

  test("retains the missing API failure when file access is injected", async () => {
    // Given: injected file access without an engine API.
    const provider = await Effect.runPromise(
      LandoProvider.makeRuntimeProvider({
        platform: "linux",
        sanitizeAppliedPlan: stripHostProxyRunLando,
        logFileAccess: makeMemoryLogFileAccess().access,
      }),
    );
    // When: planful logs are requested.
    const result = await Effect.runPromise(
      Effect.result(
        Stream.runCollect(provider.logs({ app: appId, service: node.name, plan }, { follow: false })),
      ),
    );
    // Then: the provider still requires its runtime API.
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ProviderUnavailableError", providerId: "lando", operation: "logs" },
    });
  });
  test("returns historical logs as a finite stream", async () => {
    const fake = makeFakeApi(frame("stdout", "2026-05-14T00:00:00Z lando logs ready\n"));

    const chunks = await Effect.runPromise(
      logs(plan, { app: appId, service: node.name }, { follow: false }, { api: fake.api }).pipe(
        Stream.runCollect,
      ),
    );

    expect(collectLines(chunks)).toContain("lando logs ready");
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.method).toBe("GET");
    expect(fake.calls[0]?.path).toContain("/containers/lando-logsapp--node/logs?");
    expect(fake.calls[0]?.path).toContain("follow=false");
  });

  test("decodes raw Podman log bytes", async () => {
    const fake = makeFakeApi(textEncoder.encode("2026-05-14T00:00:00Z raw podman ready\n"));

    const chunks = await Effect.runPromise(
      logs(plan, { app: appId, service: node.name }, { follow: false }, { api: fake.api }).pipe(
        Stream.runCollect,
      ),
    );

    expect(Array.from(chunks, (chunk) => [chunk.service, chunk.stream, chunk.line])).toEqual([
      [node.name, "stdout", "raw podman ready"],
    ]);
  });

  test("does not lock into framed mode after an empty chunk", async () => {
    const fake = makeFakeApi(
      new Uint8Array(0),
      textEncoder.encode("2026-05-14T00:00:00Z raw podman after empty chunk\n"),
    );

    const chunks = await Effect.runPromise(
      logs(plan, { app: appId, service: node.name }, { follow: false }, { api: fake.api }).pipe(
        Stream.runCollect,
      ),
    );

    expect(Array.from(chunks, (chunk) => [chunk.service, chunk.stream, chunk.line])).toEqual([
      [node.name, "stdout", "raw podman after empty chunk"],
    ]);
  });

  test("follow defaults to true and streams new chunks", async () => {
    const fake = makeFakeApi(frame("stdout", "first\n"), frame("stderr", "second\n"));

    const chunks = await Effect.runPromise(
      logs(plan, { app: appId, service: node.name }, {}, { api: fake.api }).pipe(Stream.runCollect),
    );

    expect(Array.from(chunks, (chunk) => [chunk.stream, chunk.line])).toEqual([
      ["stdout", "first"],
      ["stderr", "second"],
    ]);
    expect(fake.calls[0]?.path).toContain("follow=true");
  });

  test("forwards the since cursor to the Podman logs query", async () => {
    const fake = makeFakeApi(frame("stdout", "windowed\n"));

    await Effect.runPromise(
      logs(
        plan,
        { app: appId, service: node.name },
        { follow: false, since: "1778371200" },
        { api: fake.api },
      ).pipe(Stream.runCollect),
    );

    expect(fake.calls[0]?.path).toContain("since=1778371200");
  });

  test.skipIf(resolveLiveProviderSocket() === undefined)(
    "streams logs from a live Podman service",
    async () => {
      const socketPath = resolveLiveProviderSocket()?.socketPath;
      expect(socketPath).toBeTruthy();
      const api = makePodmanApiClient(socketPath ?? "");

      await withLiveDataRoot({ api, prefix: "lando-logs-live-" }, async (root) => {
        const slug = root.uniqueName("logsapp");
        const liveAppId = AppId.make(slug);
        const liveNode: ServicePlan = makeServicePlanFixture({
          ...node,
          mounts: [
            {
              type: "bind",
              role: "app",
              source: root.appRoot,
              target: PortablePath.make("/app"),
              readOnly: false,
              excludes: [],
              includes: [],
              realization: "passthrough",
            },
          ],
        });
        const livePlan: AppPlan = makeExecutableAppPlanFixture({
          ...plan,
          id: liveAppId,
          slug,
          root: root.appRoot,
          identity: root.identityFor(),
          networking: root.networkingFor(slug, [liveNode.name]),
          services: { [liveNode.name]: liveNode },
        });
        const helperOptions = await Effect.runPromise(containerHelperTestOptions(api));
        await Effect.runPromise(acquirePlanImages(livePlan, api));
        await Effect.runPromise(bringUp(livePlan, { api, ...helperOptions }));
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        const chunks = await Effect.runPromise(
          logs(
            livePlan,
            { app: liveAppId, service: liveNode.name },
            { follow: true, tail: 20 },
            { api },
          ).pipe(Stream.take(1), Stream.runCollect),
        );

        expect(collectLines(chunks).join("\n")).toContain("lando logs ready");
        await Effect.runPromise(
          bringDown(livePlan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
      });
    },
    60_000,
  );
});
