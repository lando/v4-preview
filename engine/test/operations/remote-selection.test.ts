import { expect, test } from "bun:test";
import type { RemoteEnvironment } from "@lando/sdk/schema";
import { Dataset, RemoteSource } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";
import { appPull, appPush, appRemoteEnvList } from "../../src/operations/remote.ts";
import { makeExistingPlanHarness, supervisedStopDocument } from "./existing-plan-purpose-support.ts";

const source = (environments: readonly RemoteEnvironment[], actions: string[]) =>
  RemoteSource.of({
    id: "vendor",
    configSchema: Schema.Unknown,
    capabilities: { environments: true, push: true, datasets: ["config"] },
    listEnvironments: () => Effect.succeed(environments),
    resolve: (_config, env) => Effect.succeed({ remote: "dev", env, dataset: "config" }),
    fetch: ({ env }) => {
      actions.push(`fetch ${env}`);
      return Effect.succeed({ _tag: "stream" as const });
    },
    send: ({ env }) => Effect.sync(() => void actions.push(`send ${env}`)),
  });

const document = supervisedStopDocument({ name: "selection", remotes: { dev: { source: "vendor" } } });
const environments = [{ id: "live", protected: true }, { id: "test" }, { id: "dev" }];

test.each([
  { verb: "pull", choices: environments },
  {
    verb: "pull",
    choices: [
      { id: "live", protected: true, default: true },
      { id: "test", default: true },
    ],
  },
  { verb: "push", choices: [{ id: "test", default: true }] },
  { verb: "push", choices: environments },
  { verb: "pull", choices: [] },
  { verb: "push", choices: [] },
])("unnamed $verb stops before confirmation and data movement with $choices", async ({ verb, choices }) => {
  const h = await makeExistingPlanHarness({ document });
  const actions: string[] = [];
  const dataset = Dataset.of({
    id: "test",
    kind: "config",
    capabilities: { capture: true, apply: true },
    artifactFormat: { endpoint: "stream" },
    capture: () => {
      actions.push("capture");
      return Effect.succeed({ _tag: "stream" as const });
    },
    apply: () => Effect.succeed({ changed: true }),
    localStore: () => Effect.succeed(null),
  });
  const layer = Layer.mergeAll(
    h.layer,
    Layer.succeed(RemoteSource, source(choices, actions)),
    Layer.succeed(Dataset, dataset),
  );
  try {
    const sync = verb === "push" ? appPush : appPull;
    const result = await Effect.runPromise(
      Effect.result(
        sync({ cwd: h.root }, undefined, () => {
          actions.push("prompt");
          return Effect.succeed(true);
        }),
      ).pipe(Effect.provide(layer)),
    );
    expect(actions).toEqual([]);
    expect(result).toMatchObject({
      failure: {
        _tag: "RemoteError",
        remote: "dev",
        remediation: expect.stringContaining(
          choices.length ? `lando ${verb} dev@test` : "app:remote:env:list",
        ),
      },
    });
  } finally {
    await h.cleanup();
  }
});

test("sync shortens long environment lists and masks credentials in the choices and example", async () => {
  const h = await makeExistingPlanHarness({ document });
  const secret = "token=private-environment-canary";
  const remote = source([{ id: secret }, ...environments, { id: "qa" }, { id: "last" }], []);
  try {
    const layer = Layer.merge(h.layer, Layer.succeed(RemoteSource, remote));
    const listed = await Effect.runPromise(appRemoteEnvList({ cwd: h.root }).pipe(Effect.provide(layer)));
    expect(listed[0]?.id).toContain("[redacted]");
    const result = await Effect.runPromise(
      Effect.result(appPush({ cwd: h.root })).pipe(Effect.provide(layer)),
    );
    expect(result).toMatchObject({
      failure: { _tag: "RemoteError", message: expect.stringMatching(/\[redacted\].*live.*test.*1 more/) },
    });
    expect(JSON.stringify(result)).not.toContain("private-environment-canary");
  } finally {
    await h.cleanup();
  }
});

test("an installed source id cannot bypass the app's named remotes", async () => {
  const h = await makeExistingPlanHarness({ document });
  try {
    await expect(
      Effect.runPromise(
        appRemoteEnvList({ cwd: h.root, remote: "vendor" }).pipe(
          Effect.provideService(RemoteSource, source(environments, [])),
          Effect.provide(h.layer),
        ),
      ),
    ).rejects.toMatchObject({
      _tag: "RemoteError",
      remote: "vendor",
      message: expect.stringContaining("dev"),
    });
  } finally {
    await h.cleanup();
  }
});

test("a padded environment name still needs force when that environment is protected", async () => {
  const h = await makeExistingPlanHarness({ document });
  const actions: string[] = [];
  const vendor = source(environments, actions);
  const layer = Layer.mergeAll(
    h.layer,
    Layer.succeed(RemoteSource, {
      ...vendor,
      capabilities: { ...vendor.capabilities, protectedByDefault: ["live"] },
    }),
    Layer.succeed(
      Dataset,
      Dataset.of({
        id: "test",
        kind: "config",
        capabilities: { capture: true, apply: true },
        artifactFormat: { endpoint: "stream" },
        capture: () => Effect.succeed({ _tag: "stream" as const }),
        apply: () => Effect.succeed({ changed: true }),
        localStore: () => Effect.succeed(null),
      }),
    ),
  );
  try {
    const push = appPush({ cwd: h.root, env: " live ", yes: true });
    const failure = await Effect.runPromise(push.pipe(Effect.provide(layer), Effect.flip));
    expect(failure).toMatchObject({ _tag: "RemoteProtectedEnvError", env: "live" });
    expect(actions).toEqual([]);
  } finally {
    await h.cleanup();
  }
});
