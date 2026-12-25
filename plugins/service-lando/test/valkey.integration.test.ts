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
import { valkeyServiceType } from "../src/services/valkey.ts";
import { composeServicePlan, serviceVolumeStores } from "./support/compose-harness.ts";

const providerId = ProviderId.make("lando");
const VALKEY_PORT = 31279;

const metadata = {
  resolvedAt: "2026-05-28T00:00:00Z",
  source: "valkey.integration.test",
  runtime: 4 as const,
};

/**
 * Send a single Valkey/RESP command over the Valkey TCP endpoint. The integration
 * boots `valkey/valkey:8` which speaks the Redis Serialization Protocol (RESP),
 * so we hand-encode the inline command form (`PING\r\n`, `SET foo bar\r\n`,
 * `GET foo\r\n`) and parse the first RESP reply byte to know when the response
 * is complete.
 *
 * - `+` → simple string ending at the first `\r\n` (used by `PING`, `SET`).
 * - `$` → bulk string with a length prefix; we read until two `\r\n` markers
 *   appear, the first terminating the length line and the second the payload.
 * - `-` → error reply ending at the first `\r\n`.
 */
const sendValkeyCommand = (port: number, command: string): Promise<string> =>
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

    const isComplete = (response: string): boolean => {
      if (response.length === 0) return false;
      const first = response.charCodeAt(0);
      // `+` simple string or `-` error → single line terminated by \r\n
      if (first === 0x2b /* + */ || first === 0x2d /* - */) return response.includes("\r\n");
      // `$` bulk string → length line + payload + \r\n
      if (first === 0x24 /* $ */) {
        const firstCrlf = response.indexOf("\r\n");
        if (firstCrlf === -1) return false;
        const length = Number.parseInt(response.slice(1, firstCrlf), 10);
        if (Number.isNaN(length)) return false;
        if (length === -1) return true; // nil bulk string `$-1\r\n`
        return response.length >= firstCrlf + 2 + length + 2;
      }
      // Fallback: any line terminator (covers `:` integer replies).
      return response.includes("\r\n");
    };

    socket.setEncoding("utf8");
    socket.setTimeout(10_000, () => finish(new Error(`Timed out waiting for valkey response to ${command}`)));
    socket.on("data", (chunk) => {
      output += chunk;
      if (isComplete(output)) finish();
    });
    socket.on("error", (err) => finish(err));
    socket.on("close", () => {
      if (!settled) finish(new Error(`Valkey connection closed before complete response: ${output}`));
    });
  });

const waitForValkey = async (port: number, timeoutMs: number): Promise<void> => {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  let lastError: unknown;
  while ((await Effect.runPromise(Clock.currentTimeMillis)) < deadline) {
    try {
      const output = await sendValkeyCommand(port, "PING\r\n");
      expect(output).toMatch(/^\+PONG/);
      return;
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error(`Valkey endpoint not ready on ${port} within ${timeoutMs}ms: ${String(lastError)}`);
};

describe("valkey service type — live integration: RESP ping/set/get", () => {
  test.skipIf(resolveLiveProviderSocket() === undefined)(
    "boots Valkey and pings/sets/gets a key through the exposed RESP endpoint",
    async () => {
      const socketPath = resolveLiveProviderSocket()?.socketPath ?? "";
      expect(socketPath).toBeTruthy();

      const api = makePodmanApiClient(socketPath);
      await withLiveDataRoot({ api, prefix: "lando-valkey-int-" }, async (root) => {
        const appRootStr = root.appRoot;
        const slug = root.uniqueName("valkeyinttest");
        const hostPort = await allocateFreePort();
        const landofile = Schema.decodeUnknownSync(LandofileShape)({
          name: slug,
          services: {
            cache: { type: "valkey", port: VALKEY_PORT, ports: [`${hostPort}:${VALKEY_PORT}`] },
          },
        });
        const service = landofile.services?.[ServiceName.make("cache")];
        if (service === undefined) throw new Error("cache service missing");

        const appRoot = root.appRoot;
        const cache = await composeServicePlan({
          serviceType: valkeyServiceType,
          service,
          appRoot: appRootStr,
          serviceName: "cache",
          metadata,
        });
        const plan = CurrentExecutableAppPlan.make(
          makeExecutableAppPlanFixture({
            id: AppId.make(slug),
            name: "Valkey Integration App",
            slug,
            root: appRoot,
            identity: root.identityFor(),
            networking: root.networkingFor(slug, [cache.name]),
            provider: providerId,
            services: { [cache.name]: cache },
            stores: serviceVolumeStores(cache),
            metadata: cache.metadata,
            primaryService: undefined,
          }),
        );

        await Effect.runPromise(acquirePlanImages(plan, api));
        const applied = await Effect.runPromise(bringUp(plan, { api }));
        expect(applied.changed).toBe(true);

        await waitForValkey(hostPort, 60_000);

        const pingOutput = await sendValkeyCommand(hostPort, "PING\r\n");
        expect(pingOutput).toBe("+PONG\r\n");

        const setOutput = await sendValkeyCommand(hostPort, "SET foo bar\r\n");
        expect(setOutput).toBe("+OK\r\n");

        const getOutput = await sendValkeyCommand(hostPort, "GET foo\r\n");
        expect(getOutput).toBe("$3\r\nbar\r\n");
        await Effect.runPromise(
          bringDown(plan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
      });
    },
    120_000,
  );
});
