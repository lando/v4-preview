import { describe, expect, test } from "bun:test";
import { withLiveDataRoot } from "@lando/container-runtime/testing/live-data-root";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { makePodmanApiClient } from "@lando/provider-podman";
import { RuntimeProvider } from "@lando/sdk/services";
import { runProviderContract } from "@lando/sdk/test";
import { Effect, References } from "effect";
import { makeProviderLayer } from "./support/contract-provider-layer.ts";

describe("provider-podman RuntimeProvider contract", () => {
  test.skipIf(resolveLiveProviderSocket() === undefined)(
    "passes the SDK provider contract suite against a live Podman socket",
    async () => {
      const socketPath = resolveLiveProviderSocket()?.socketPath;
      expect(socketPath).toBeTruthy();

      const api = makePodmanApiClient(socketPath ?? "");
      const provider = await Effect.runPromise(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              podmanApi: api,
              platform: "linux",
            }),
          ),
        ),
      );

      await withLiveDataRoot({ api, prefix: "podman-contract-live-", providerId: "podman" }, (root) =>
        Effect.runPromise(
          runProviderContract(provider, undefined, { identity: root.identityFor() }).pipe(
            Effect.provideService(References.MinimumLogLevel, "Debug"),
          ),
        ),
      );
    },
    180_000,
  );
});
