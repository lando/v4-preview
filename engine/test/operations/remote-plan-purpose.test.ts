import { expect, test } from "bun:test";
import { Dataset, RemoteSource } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";
import { appPull } from "../../src/operations/remote.ts";
import { makeExistingPlanHarness, supervisedStopDocument } from "./existing-plan-purpose-support.ts";

test("remote pull plans an app with a supervised stop signal as an existing app", async () => {
  // Given a started app whose Landofile sets a stop signal only a create would refuse
  const document = supervisedStopDocument({
    name: "remote-existing",
    remotes: { test: { source: "test" } },
  });
  const h = await makeExistingPlanHarness({
    document,
    yaml: `name: remote-existing
runtime: 4
services:
  app:
    type: python:3.12
    command: python -m http.server
    stop_signal: SIGCHLD
remotes:
  test:
    source: test
`,
  });
  const fetched: string[] = [];
  const remote = RemoteSource.of({
    id: "test",
    capabilities: { environments: true, push: false, datasets: ["config"] },
    configSchema: Schema.String,
    listEnvironments: () => Effect.succeed([{ id: "dev", default: true }]),
    resolve: (_config, env, _dataset) => Effect.succeed({ remote: "test", env, dataset: "config" }),
    fetch: (locator) => {
      fetched.push(String(locator.dataset));
      return Effect.succeed({ _tag: "stream" as const });
    },
    send: () => Effect.void,
  });
  const dataset = Dataset.of({
    id: "test",
    kind: "config",
    capabilities: { capture: true, apply: true },
    artifactFormat: { endpoint: "stream" },
    capture: () => Effect.succeed({ _tag: "stream" as const }),
    apply: () => Effect.succeed({ changed: true }),
    localStore: () => Effect.succeed(null),
  });
  const layer = Layer.mergeAll(h.layer, Layer.succeed(RemoteSource, remote), Layer.succeed(Dataset, dataset));
  try {
    // When
    const result = await Effect.runPromise(
      appPull({ cwd: h.root, yes: true, noSnapshot: true }).pipe(Effect.provide(layer)),
    );
    // Then the command reaches the remote and applies its dataset instead of refusing the stop signal
    expect(result).toMatchObject({
      direction: "pull",
      remote: "test",
      env: "dev",
      datasets: ["config"],
      changed: true,
    });
    expect(fetched).toEqual(["config"]);
  } finally {
    await h.cleanup();
  }
});
