import { describe, expect, test } from "bun:test";
import { createConnection } from "node:net";

import { allocateFreePort, withLiveDataRoot } from "@lando/container-runtime/testing/live-data-root";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { bringDown, bringUp, makePodmanApiClient } from "@lando/provider-lando";
import { AppId, CurrentExecutableAppPlan, LandofileShape, ProviderId, ServiceName } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { Clock, Effect, Schema } from "effect";
import { memcachedServiceType } from "../src/services/memcached.ts";
import { composeServicePlan } from "./support/compose-harness.ts";

const providerId = ProviderId.make("lando");
const MEMCACHED_PORT = 31285;

const metadata = {
  resolvedAt: "2026-05-28T00:00:00Z",
  source: "memcached.integration.test",
  runtime: 4 as const,
};

const sendMemcachedCommand = (
  port: number,
  command: string,
  isDone: (output: string) => boolean,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port }, () => socket.write(command));
    let output = "";
    let settled = false;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err !== undefined) reject(err);
      else resolve(output);
    };

    socket.setEncoding("utf8");
    socket.setTimeout(10_000, () =>
      finish(new Error(`Timed out waiting for memcached response to ${command}`)),
    );
    socket.on("data", (chunk) => {
      output += chunk;
      if (isDone(output)) finish();
    });
    socket.on("error", (err) => finish(err));
    socket.on("close", () => {
      if (!settled) finish(new Error(`Memcached connection closed before complete response: ${output}`));
    });
  });

const waitForMemcached = async (port: number, timeoutMs: number): Promise<void> => {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  let lastError: unknown;
  while ((await Effect.runPromise(Clock.currentTimeMillis)) < deadline) {
    try {
      const output = await sendMemcachedCommand(port, "version\r\n", (response) =>
        response.startsWith("VERSION "),
      );
      expect(output).toMatch(/^VERSION /);
      return;
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error(`Memcached endpoint not ready on ${port} within ${timeoutMs}ms: ${String(lastError)}`);
};

describe("memcached service type — live integration: text protocol set/get", () => {
  test.skipIf(resolveLiveProviderSocket() === undefined)(
    "boots Memcached and sets/gets a key through the exposed text protocol endpoint",
    async () => {
      const socketPath = resolveLiveProviderSocket()?.socketPath ?? "";
      expect(socketPath).toBeTruthy();

      const api = makePodmanApiClient(socketPath);
      await withLiveDataRoot({ api, prefix: "lando-memcached-int-" }, async (root) => {
        const appRootStr = root.appRoot;
        const slug = root.uniqueName("memcachedinttest");
        const hostPort = await allocateFreePort();
        const landofile = Schema.decodeUnknownSync(LandofileShape)({
          name: slug,
          services: {
            cache: {
              type: "memcached",
              port: MEMCACHED_PORT,
              ports: [`${hostPort}:${MEMCACHED_PORT}`],
            },
          },
        });
        const service = landofile.services?.[ServiceName.make("cache")];
        if (service === undefined) throw new Error("cache service missing");

        const appRoot = root.appRoot;
        const cache = await composeServicePlan({
          serviceType: memcachedServiceType,
          service,
          appRoot: appRootStr,
          serviceName: "cache",
          metadata,
        });
        const plan = CurrentExecutableAppPlan.make(
          makeExecutableAppPlanFixture({
            id: AppId.make(slug),
            name: "Memcached Integration App",
            slug,
            root: appRoot,
            identity: root.identityFor(),
            networking: root.networkingFor(slug, [cache.name]),
            provider: providerId,
            services: { [cache.name]: cache },
            metadata: cache.metadata,
            primaryService: undefined,
          }),
        );

        await Effect.runPromise(acquirePlanImages(plan, api));
        const applied = await Effect.runPromise(bringUp(plan, { api }));
        expect(applied.changed).toBe(true);

        await waitForMemcached(hostPort, 60_000);
        const setOutput = await sendMemcachedCommand(hostPort, "set foo 0 0 3\r\nbar\r\n", (output) =>
          output.endsWith("STORED\r\n"),
        );
        expect(setOutput).toBe("STORED\r\n");

        const getOutput = await sendMemcachedCommand(hostPort, "get foo\r\n", (output) =>
          output.endsWith("END\r\n"),
        );
        expect(getOutput).toBe("VALUE foo 0 3\r\nbar\r\nEND\r\n");
        await Effect.runPromise(
          bringDown(plan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
      });
    },
    120_000,
  );
});
