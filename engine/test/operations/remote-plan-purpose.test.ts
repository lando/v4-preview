import { expect, test } from "bun:test";
import { join } from "node:path";
import { Dataset, RemoteSource } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";
import {
  appPull,
  appPush,
  appRemoteEnvList,
  appRemoteList,
  appRemoteSetup,
  appRemoteTest,
} from "../../src/operations/remote.ts";
import { ProjectApprovals } from "../../src/project-approval/authorize.ts";
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";
import { layerDefault } from "../../src/services/landofile-live.ts";
import { makeExistingPlanHarness, supervisedStopDocument } from "./existing-plan-purpose-support.ts";

test("list and both sync directions use the same effective remotes and dataset bindings as planning", async () => {
  const h = await makeExistingPlanHarness({
    document: { name: "unused" },
    yaml: `name: layered
agentEnv:
  enabled: false
includes: [remote.yml]
services:
  web:
    type: python:3.12
    home: false
variants:
  - when: "{{ boolean(env.ENABLED) }}"
    config:
      remotes:
        conditional:
          source: test
          endpoint: "{{ env.REMOTE_TOKEN }}"
      sync:
        config:
          service: web
`,
  });
  const secret = "resolved-remote-private-canary";
  const asked = new Set<string>();
  const transfers: { direction: string; endpoint: string | undefined; env: string }[] = [];
  const remote = RemoteSource.of({
    id: "test",
    capabilities: { environments: true, push: true, datasets: ["config"] },
    configSchema: Schema.String,
    listEnvironments: (config) =>
      Effect.succeed([
        {
          id: config.endpoint === secret ? "private" : String(config.endpoint),
          label: String(config.endpoint),
        },
      ]),
    test: (config) =>
      Effect.succeed({ ok: config.endpoint === secret, message: `checked ${config.endpoint}` }),
    resolve: (config, env) =>
      Effect.succeed({ remote: "test", env, dataset: "config", endpoint: String(config.endpoint) }),
    fetch: ({ endpoint, env }) =>
      Effect.sync(() => {
        transfers.push({ direction: "pull", endpoint, env });
        return { _tag: "stream" as const };
      }),
    send: ({ endpoint, env }) =>
      Effect.sync(() => {
        transfers.push({ direction: "push", endpoint, env });
      }),
  });
  const dataset = Dataset.of({
    id: "test",
    kind: "config",
    capabilities: { capture: true, apply: true },
    artifactFormat: { endpoint: "stream" },
    capture: (ctx) =>
      ctx.service === "web" ? Effect.succeed({ _tag: "stream" as const }) : Effect.die("missing binding"),
    apply: (ctx) => Effect.succeed({ changed: ctx.service === "web" }),
    localStore: () => Effect.succeed(null),
  });
  try {
    await Bun.write(
      join(h.root, "remote.yml"),
      "remotes:\n  included:\n    source: test\n    endpoint: dev\n",
    );
    await Bun.write(
      join(h.root, ".lando.local.yml"),
      "remotes:\n  local:\n    source: test\n    endpoint: stage\n",
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const entries = yield* appRemoteList({ cwd: h.root });
        expect(entries).toContainEqual({
          name: "conditional",
          config: { source: "test", endpoint: "[redacted]" },
        });
        expect(entries.map(({ name }) => name).sort()).toEqual(["conditional", "included", "local"]);
        const conditional = { cwd: h.root, remote: "conditional" };
        expect(yield* appRemoteEnvList(conditional)).toEqual([{ id: "private", label: "[redacted]" }]);
        for (const check of [appRemoteTest, appRemoteSetup]) {
          const result = yield* check(conditional);
          expect(result.ok).toBe(true);
          expect(result.message).not.toContain(secret);
          expect(result.message).toContain("[redacted]");
        }
        for (const [name, env] of Object.entries({
          conditional: "private",
          included: "dev",
          local: "stage",
        })) {
          for (const sync of [appPull, appPush]) {
            const result = yield* sync({
              cwd: h.root,
              remote: name,
              ...(sync === appPush ? { env } : {}),
              yes: true,
            });
            expect(result).toMatchObject({ remote: name, env, changed: true });
            expect(transfers.splice(0)).toEqual([
              {
                direction: sync === appPull ? "pull" : "push",
                endpoint: name === "conditional" ? secret : env,
                env,
              },
            ]);
          }
        }
      }).pipe(
        Effect.provide(layerDefault),
        Effect.provideService(HostExecutionDefaults, {
          cwd: h.root,
          platform: process.platform,
          env: { ENABLED: "1", REMOTE_TOKEN: secret },
        }),
        Effect.provideService(RemoteSource, remote),
        Effect.provideService(Dataset, dataset),
        Effect.provideService(ProjectApprovals, ({ grants }) =>
          Effect.sync(() => {
            for (const { scope } of grants) asked.add(scope);
          }),
        ),
        Effect.provide(h.layer),
      ),
    );
    expect([...asked].sort()).toEqual(["environment:ENABLED", "environment:REMOTE_TOKEN"]);
  } finally {
    await h.cleanup();
  }
});

test("an unnamed operation cannot pick an included remote before the app's own remote", async () => {
  const h = await makeExistingPlanHarness({
    document: { name: "unused" },
    yaml: "name: layered\nincludes: [base.yml]\nremotes:\n  dev:\n    source: test\n",
  });
  try {
    await Bun.write(join(h.root, "base.yml"), "remotes:\n  prod:\n    source: test\n");
    const options = { cwd: h.root };
    for (const operation of [
      Effect.asVoid(appPull(options)),
      Effect.asVoid(appPush(options)),
      Effect.asVoid(appRemoteTest(options)),
      Effect.asVoid(appRemoteSetup(options)),
      Effect.asVoid(appRemoteEnvList(options)),
    ]) {
      await expect(
        Effect.runPromise(operation.pipe(Effect.provide(layerDefault), Effect.provide(h.layer))),
      ).rejects.toMatchObject({
        _tag: "RemoteError",
        message: expect.stringMatching(/2.*dev.*prod/),
        remediation: expect.stringContaining("--remote=dev"),
      });
    }
  } finally {
    await h.cleanup();
  }
});

test("remote pull plans an app with a supervised stop signal as an existing app", async () => {
  // Given a started app whose Landofile sets a stop signal only a create would refuse
  const document = supervisedStopDocument({
    name: "remote-existing",
    remotes: { test: { source: "test" } },
  });
  const h = await makeExistingPlanHarness({
    document,
    yaml: `name: remote-existing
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
    listEnvironments: () => Effect.succeed([{ id: "live" }, { id: "stage", default: true }]),
    resolve: (_config, env, _dataset) => Effect.succeed({ remote: "test", env, dataset: "config" }),
    fetch: (locator) => {
      fetched.push(`${locator.env}/${locator.dataset}`);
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
      env: "stage",
      datasets: ["config"],
      changed: true,
    });
    expect(fetched).toEqual(["stage/config"]);
  } finally {
    await h.cleanup();
  }
});
