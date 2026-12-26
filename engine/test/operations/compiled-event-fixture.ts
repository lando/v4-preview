import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LANDOFILE_LOAD_POLICY } from "@lando/landofile/load-expression-file";
import { loadLandofileFile } from "@lando/landofile/service";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { AbsolutePath, type AppPlan, GlobalConfig } from "@lando/sdk/schema";
import {
  type CommandSpec,
  ConfigService,
  type ExecTarget,
  PluginRegistry,
  RuntimeProviderRegistry,
  SecretStore,
  type ServiceType,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer, Schema, Stream } from "effect";
import { runAppEvent } from "../../src/operations/events.ts";
import * as Invocation from "../../src/operations/tooling-compile.ts";
import { effectiveToolingForPlan } from "../../src/planner/effective-tooling.ts";
import * as Registry from "../../src/plugins/registry.ts";
import * as Resolver from "../../src/services/environment-value-resolver.ts";
import {
  EventCommandExecutor,
  type EventCommandExecutorInput,
} from "../../src/services/event-command-executor.ts";
import * as Events from "../../src/services/event-service.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import * as Tooling from "../../src/services/tooling-engine.ts";
import { planApp } from "../plan-app.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import { admitAndCompileTooling } from "./compile-tooling-fixture.ts";

const serviceType: ServiceType = {
  id: "event-literals",
  name: "event-literals",
  base: "l337",
  schema: Schema.Unknown,
  resolve: (input) => Effect.succeed({ base: "l337", normalizedConfig: input.service, features: [] }),
};

/** Compiles and plans a real Landofile, then runs its events through the real container tooling engine. */
export const compiledEventFixture = async (
  source: string,
  globalConfig: typeof GlobalConfig.Encoded = {},
) => {
  const root = await mkdtemp(join(tmpdir(), "lando-event-literals-"));
  const file = join(root, ".lando.yml");
  await writeFile(join(root, "payload.txt"), "{{ env.CANARY }} ${secret:CANARY}");
  await writeFile(
    file,
    `name: event-literals\nservices:\n  web:\n    type: ${serviceType.id}\n    image: alpine:3.22\n    home: false\n${source}`,
  );
  const loaded = await Effect.runPromise(
    loadLandofileFile(file, {
      appRoot: root,
      layer: "canonical",
      policy: DEFAULT_LANDOFILE_LOAD_POLICY,
      pendingSites: [],
      compilationContext: { appRoot: AbsolutePath.make(root), env: { CANARY: "captured-canary" } },
    }),
  );
  const config = Schema.decodeUnknownSync(GlobalConfig)(globalConfig);
  const configLayer = Layer.succeed(
    ConfigService,
    ConfigService.of({ load: Effect.succeed(config), get: (key) => Effect.succeed(config[key]) }),
  );
  const plan = await Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* PluginRegistry;
      return yield* planApp(
        { purpose: "create", landofile: loaded, providerCapabilities: TestRuntimeProvider.capabilities },
        Layer.mergeAll(
          Layer.succeed(PluginRegistry, { ...registry, loadServiceType: () => Effect.succeed(serviceType) }),
          configLayer,
        ),
      );
    }).pipe(Effect.provide(Registry.layerWith({ bundled: false }, []))),
  );
  const specs: CommandSpec[] = [];
  const canonical: EventCommandExecutorInput[] = [];
  const reads: string[] = [];
  const provider = {
    ...TestRuntimeProvider,
    execStream: (_target: ExecTarget, spec: CommandSpec) =>
      Stream.suspend(() => {
        specs.push(spec);
        return Stream.make({ exitCode: 0 });
      }),
  };
  const security = Layer.mergeAll(
    Layer.succeed(RedactionService, makeRedactionService()),
    Layer.succeed(SecretStore, {
      id: "event-literals",
      get: (key) => Effect.sync(() => reads.push(key)).pipe(Effect.as("secret-canary")),
      has: (key) => Effect.sync(() => reads.push(`has:${key}`)).pipe(Effect.as(true)),
      list: Effect.sync(() => reads.push("list")).pipe(Effect.as([])),
    }),
  );
  const resolver = Resolver.layer.pipe(Layer.provideMerge(security));
  const runtime = Layer.mergeAll(
    BunProcessRunner.layer,
    Events.layer,
    Layer.succeed(PrivateFileAccessService, ownerOnlyFileAccess),
    configLayer,
    resolver,
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([plan.provider]),
        select: () => Effect.succeed(provider),
      }),
    ),
    Tooling.layer.pipe(Layer.provide(resolver)),
    Layer.succeed(EventCommandExecutor, {
      validate: () => Effect.void,
      run: (input) =>
        Effect.sync(() => canonical.push(input)).pipe(Effect.as({ exitCode: 0, stdout: "", stderr: "" })),
    }),
  );
  return {
    plan,
    runtime,
    specs,
    reads,
    canonical,
    close: () => rm(root, { recursive: true, force: true }),
    event: (app: AppPlan = plan) =>
      Effect.runPromise(
        runAppEvent(app, "pre-start", { CANARY: "runtime-canary" }).pipe(Effect.provide(runtime)),
      ),
    direct: () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const task = effectiveToolingForPlan(plan)?.check;
          if (task === undefined) return yield* Effect.die("missing check task");
          const compiled = yield* admitAndCompileTooling({
            name: "check",
            lookupKey: "check",
            task,
            source: { path: file, task: "check" },
          });
          return yield* Invocation.executeToolingInvocations({
            plan,
            tool: "check",
            invocations: compiled.invocations,
            requiresProvider: true,
          });
        }).pipe(Effect.provide(runtime)),
      ),
  };
};
