import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMMAND_SUPERVISION_EXTENSION_KEY,
  serviceProcessIntent,
} from "@lando/container-runtime/command-supervision";
import { definePlugin } from "@lando/sdk/plugins";
import { AbsolutePath, AppId, PluginManifest, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import type { AppFeatureDefinition } from "@lando/sdk/services";
import { AppPlanSanitizer } from "@lando/sdk/services";
import { TestRuntimeProvider, makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { Effect, Layer, Result, Schema } from "effect";
import { bundledPluginModules } from "../../src/composition.ts";
import * as Registry from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as PlanSanitizer from "../../src/subsystems/host-proxy/plan-sanitizer-live.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { planApp } from "../plan-app.ts";

const web = ServiceName.make("web");

const mutationPlugin = (feature: {
  readonly id: string;
  readonly app: (selected: { readonly setCommand: (command: ReadonlyArray<string>) => void }) => void;
}) =>
  definePlugin({
    name: "@example/command-supervision-mutation",
    manifest: Schema.decodeUnknownSync(PluginManifest)({
      name: "@example/command-supervision-mutation",
      version: "1.0.0",
      api: 4,
      entry: "index.js",
      contributes: { appFeatures: [feature.id] },
    }),
    appFeatures: new Map([
      [
        feature.id,
        {
          id: feature.id,
          priority: 900,
          selectors: { names: [web] },
          apply: (ctx) =>
            Effect.sync(() =>
              ctx.forEachSelected((selected) =>
                feature.app({ setCommand: (command) => selected.setCommand(command) }),
              ),
            ),
        } satisfies AppFeatureDefinition,
      ],
    ]),
  });

type PlanOptions = {
  readonly kind?: "user" | "global" | "scratch";
  readonly plugin?: ReturnType<typeof mutationPlugin>;
  readonly providerCapabilities?: typeof TestRuntimeProvider.capabilities;
};

type Services = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

const planProgram = (services: Services, options: PlanOptions, appRoot: string) =>
  Effect.gen(function* () {
    const landofile = yield* compileTestLandofile({ name: "command-supervision", services }, appRoot);
    const result = yield* planApp(
      {
        purpose: "create",
        landofile,
        appRoot,
        ...(options.kind === undefined ? {} : { kind: options.kind }),
        providerCapabilities: options.providerCapabilities ?? TestRuntimeProvider.capabilities,
      },
      Layer.mergeAll(
        Registry.layerWith({ app: false, user: false }, [
          ...bundledPluginModules(),
          ...(options.plugin === undefined ? [] : [options.plugin]),
        ]),
        BunFileSystem.layer,
      ),
    );
    return result.services;
  });

const withAppRoot = async <A>(run: (appRoot: string) => Promise<A>): Promise<A> => {
  const appRoot = await mkdtemp(join(tmpdir(), "lando-command-supervision-"));
  try {
    await writeFile(
      join(appRoot, "package.json"),
      JSON.stringify({ engines: { node: "22" }, scripts: { start: "node server.mjs" } }),
    );
    return await run(appRoot);
  } finally {
    await rm(appRoot, { recursive: true, force: true });
  }
};

const planFailure = (services: Services, options: PlanOptions = {}): Promise<unknown> =>
  withAppRoot((appRoot) => Effect.runPromise(Effect.flip(planProgram(services, options, appRoot))));

const planService = async (services: Services, name: string, options: PlanOptions = {}) => {
  const planned = await withAppRoot((appRoot) => Effect.runPromise(planProgram(services, options, appRoot)));
  const service = planned[ServiceName.make(name)];
  if (service === undefined) throw new TypeError(`Expected a planned ${name} service`);
  return service;
};

const plan = (service: Readonly<Record<string, unknown>>, options: PlanOptions = {}): Promise<ServicePlan> =>
  planService({ [web]: service }, web, options);

const marker = (service: ServicePlan): unknown => service.extensions[COMMAND_SUPERVISION_EXTENSION_KEY];

test.each([
  ["a string command", { type: "node", command: "node server.mjs" }, true],
  ["an argv command", { type: "node", command: ["npm", "run", "start"] }, true],
  ["a launcher command", { type: "node", command: [":node-local", "npm", "run", "start"] }, true],
  [
    "an authored entrypoint plus a command",
    { type: "node", command: "node server.mjs", entrypoint: ["tini", "--"] },
    true,
  ],
  ["a postgres argv command", { type: "postgres", command: ["postgres", "-c", "fsync=off"] }, true],
  ["an nginx argv command", { type: "nginx", command: ["nginx", "-g", "daemon off;"] }, true],
  ["a catalog default", { type: "node" }, false],
  ["an empty argv command", { type: "node", command: [] }, false],
  ["an empty string command", { type: "node", command: "" }, false],
  ["init false", { type: "node", init: false, command: "node server.mjs" }, false],
  [
    "node-install-run on a service that owns PID 1",
    { type: "node", init: false, command: [":node-install-run", "start"] },
    false,
  ],
  ["a compose service", { type: "compose", image: "nginx:alpine", command: "nginx -g 'daemon off;'" }, false],
  ["an extraArgs launcher", { type: "redis", extraArgs: ["--maxmemory", "10mb"] }, false],
])(
  "supervises %s only when the author's own command runs the service",
  async (_label, service, supervised) => {
    const planned = await plan(service);
    expect(marker(planned)).toBe(supervised ? "service-run" : undefined);
  },
);

test.each(["global", "scratch"] as const)("decides supervision for a %s plan the same way", async (kind) => {
  expect(marker(await plan({ type: "node", command: "node server.mjs" }, { kind }))).toBe("service-run");
  expect(marker(await plan({ type: "node" }, { kind }))).toBeUndefined();
});

test("an app feature that replaces an authored command clears supervision", async () => {
  const planned = await plan(
    { type: "node", command: "node server.mjs" },
    {
      plugin: mutationPlugin({
        id: "test.replace-command",
        app: (selected) => selected.setCommand(["vite", "--host"]),
      }),
    },
  );
  expect(planned.command).toEqual(["vite", "--host"]);
  expect(marker(planned)).toBeUndefined();
});

test.each([
  ["an undeliverable signal", { stop_signal: "BANANA" }, "stop_signal"],
  ["a libc-reserved realtime signal", { stop_signal: "33" }, "stop_signal"],
  ["a grace period past the helper's limit", { stop_grace_period: 9_223_372_037 }, "stop_grace_period"],
] as const)("a supervised service rejects %s at its authored field", async (_label, knobs, field) => {
  const error = await planFailure({ [web]: { type: "node", command: "node server.mjs", ...knobs } });
  expect(error).toMatchObject({
    _tag: "LandofileValidationError",
    issues: [expect.objectContaining({ path: ["services", "web", field] })],
  });
});

test.each(["SIGRTMIN", "sigrtmin", "SIGRTMAX", "RTMAX-2"])(
  "a supervised service accepts %s as its stop signal",
  async (signal) => {
    // The authored stop_signal needs a provider that declares the knob; the test
    // provider does not, so this case adds it rather than testing capability policy.
    const planned = await plan(
      { type: "node", command: "node server.mjs", stop_signal: signal },
      {
        providerCapabilities: {
          ...TestRuntimeProvider.capabilities,
          composeKnobs: {
            supported: [...(TestRuntimeProvider.capabilities.composeKnobs?.supported ?? []), "stop_signal"],
          },
        },
      },
    );
    expect(marker(planned)).toBe("service-run");
  },
);

test("a supervised plan never carries the helper path inside its process", async () => {
  const planned = await plan({ type: "node", command: ["npm", "run", "start"] });
  const text = (command: ServicePlan["command"] | undefined): string =>
    command === undefined ? "" : typeof command === "string" ? command : command.join(" ");
  expect(text(planned.command)).not.toContain("/run/lando/helper");
  expect(text(planned.entrypoint)).not.toContain("/run/lando/helper");
});

test("the marker survives persistence sanitizing", async () => {
  const planned = await plan({ type: "node", command: "node server.mjs" });
  const stored = await Effect.runPromise(
    Effect.gen(function* () {
      const sanitizer = yield* AppPlanSanitizer;
      return sanitizer.sanitizeForPersistence(
        makeExecutableAppPlanFixture({
          id: AppId.make("command-supervision"),
          name: "command-supervision",
          slug: "command-supervision",
          root: AbsolutePath.make("/srv/command-supervision"),
          provider: planned.provider,
          services: { [web]: planned },
          metadata: planned.metadata,
        }),
      );
    }).pipe(Effect.provide(PlanSanitizer.layer)),
  );
  expect(stored.services[web]?.extensions[COMMAND_SUPERVISION_EXTENSION_KEY]).toBe("service-run");
});

const stopKnobs: PlanOptions = {
  providerCapabilities: {
    ...TestRuntimeProvider.capabilities,
    composeSpec: "native",
    composeKnobs: { supported: ["stop_signal", "stop_grace_period"] },
  },
};

test.each([
  ["an argv command", ["node", "worker.js"], ["node", "worker.js"]],
  ["a shell command", "node worker.js; echo done", ["sh", "-c", "node worker.js; echo done"]],
] as const)(
  "a derived service supervises %s with its source's stop settings",
  async (_label, command, argv) => {
    const worker = await planService(
      {
        [web]: { type: "node", command: "node server.mjs", stop_signal: "SIGINT", stop_grace_period: "30s" },
        worker: { from: web, command },
      },
      "worker",
      stopKnobs,
    );
    expect(marker(worker)).toBe("service-run");
    expect(Result.getOrThrow(serviceProcessIntent(worker, "planned"))).toEqual({
      command: undefined,
      entrypoint: {
        source: "supervised",
        stop: { signal: { name: "SIGINT", number: 2 }, timeoutSeconds: 30 },
        wraps: { source: "plan", argv },
      },
    });
  },
);

test.each([
  [
    "both its own stop settings",
    { stop_signal: "SIGINT", stop_grace_period: "30s" },
    { stop_signal: "SIGQUIT", stop_grace_period: "45s" },
    { name: "SIGQUIT", number: 3 },
    45,
  ],
  [
    "neither of its own stop settings",
    { stop_signal: "SIGINT", stop_grace_period: "30s" },
    {},
    { name: "SIGINT", number: 2 },
    30,
  ],
  [
    "its own grace period and the source signal",
    { stop_signal: "SIGINT", stop_grace_period: "30s" },
    { stop_grace_period: "45s" },
    { name: "SIGINT", number: 2 },
    45,
  ],
  [
    "its own signal and the source grace period",
    { stop_signal: "SIGINT", stop_grace_period: "30s" },
    { stop_signal: "SIGQUIT" },
    { name: "SIGQUIT", number: 3 },
    30,
  ],
] as const)("a derived service uses %s", async (_label, sourceStop, workerStop, signal, timeoutSeconds) => {
  const worker = await planService(
    {
      [web]: { type: "node", ...sourceStop },
      worker: { from: web, command: ["node", "worker.js"], ...workerStop },
    },
    "worker",
    stopKnobs,
  );
  expect(marker(worker)).toBe("service-run");
  expect(Result.getOrThrow(serviceProcessIntent(worker, "planned"))).toEqual({
    command: undefined,
    entrypoint: {
      source: "supervised",
      stop: { signal, timeoutSeconds },
      wraps: { source: "plan", argv: ["node", "worker.js"] },
    },
  });
});

test.each([
  [
    "a source with init false",
    { type: "node", init: false, stop_signal: "SIGINT", stop_grace_period: "30s" },
    {},
    { stop_signal: "SIGINT", stop_grace_period: 30 },
  ],
  [
    "a compose source",
    { type: "compose", image: "node:22", stop_signal: "SIGINT", stop_grace_period: "30s" },
    { stop_signal: "SIGQUIT", stop_grace_period: "45s" },
    { stop_signal: "SIGQUIT", stop_grace_period: 45 },
  ],
] as const)(
  "a derived service from %s stays unsupervised and carries its stop settings",
  async (_label, source, workerStop, expected) => {
    const worker = await planService(
      { [web]: source, worker: { from: web, command: ["node", "worker.js"], ...workerStop } },
      "worker",
      stopKnobs,
    );
    expect(marker(worker)).toBeUndefined();
    expect(worker.extensions.compose).toMatchObject(expected);
  },
);

test.each([
  ["its own stop_signal", { stop_signal: "SIGINT" }, { stop_signal: "BANANA" }, "stop_signal"],
  [
    "its own stop_grace_period",
    { stop_grace_period: "30s" },
    { stop_grace_period: 9_223_372_037 },
    "stop_grace_period",
  ],
  [
    "its own stop_signal when it matches the source",
    { stop_signal: "BANANA" },
    { stop_signal: "BANANA" },
    "stop_signal",
  ],
] as const)("a derived service locates %s at the worker", async (_label, sourceStop, workerStop, field) => {
  const error = await planFailure(
    {
      [web]: { type: "node", ...sourceStop },
      worker: { from: web, command: ["node", "worker.js"], ...workerStop },
    },
    stopKnobs,
  );
  expect(error).toMatchObject({
    _tag: "LandofileValidationError",
    issues: [expect.objectContaining({ path: ["services", "worker", field] })],
  });
});

test.each([
  ["stop_signal", { stop_signal: "BANANA" }],
  ["stop_grace_period", { stop_grace_period: 9_223_372_037 }],
] as const)("a derived service locates an invalid inherited %s at its source", async (field, knobs) => {
  // The source runs a catalog default, so only the derived service is supervised.
  const error = await planFailure({
    [web]: { type: "node", ...knobs },
    worker: { from: web, command: ["node", "worker.js"] },
  });
  expect(error).toMatchObject({
    _tag: "LandofileValidationError",
    issues: [expect.objectContaining({ path: ["services", "web", field] })],
  });
});
