import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GlobalConfig, type LandofileShape, ProviderId, ServiceName } from "@lando/sdk/schema";
import {
  type CommandSpec,
  ConfigService,
  type ExecTarget,
  LandofileService,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer, Schema, Stream } from "effect";
import {
  loadUserLandofile,
  planLoadedApp,
  plannedAppTarget,
  resolveDesiredAppTarget,
} from "../../src/landofile/app-resolution.ts";
import { reconcileAppDataIdentity } from "../../src/operations/data-identity-reconcile.ts";
import { execApp } from "../../src/operations/exec.ts";
import { logsApp } from "../../src/operations/logs.ts";
import { buildLogsApp } from "../../src/operations/logs-build.ts";
import { runTooling } from "../../src/operations/tooling.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { HostProviderOverride } from "../../src/providers/host-provider.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import * as ProviderExecToolingEngine from "../../src/services/tooling-engine.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { testEnvironmentResolverLayer } from "../environment-values.ts";
import { pathsServiceLayer } from "../paths-service.ts";
import { withAppRoot } from "../provenance-support.ts";

const providerId = ProviderId.make("test");

/**
 * The provider realized `deploy.resources` when it created this app's containers. The runtime it
 * answers from now withholds the knob (an undelegated systemd scope does), so only a create request
 * can no longer use it.
 */
const withholdingCapabilities = {
  ...TestRuntimeProvider.capabilities,
  composeSpec: "native" as const,
  composeKnobs: {
    supported: [],
    withheld: [
      {
        key: "deploy.resources" as const,
        remediation: "Start the Lando runtime in a delegated systemd user scope.",
      },
    ],
  },
};

const document = (root: string): LandofileShape =>
  withAppRoot(
    {
      name: "exec-existing",
      agentEnv: false,
      tooling: { probe: { service: "web", cmd: "echo tooling" } },
      services: {
        [ServiceName.make("web")]: {
          type: "compose",
          image: "alpine:3.22",
          home: false as const,
          deploy: { resources: { limits: { memory: 1_000_000 } } },
        },
      },
    } satisfies LandofileShape,
    root,
  );

/**
 * A started app whose supervised service was later given a stop signal the helper cannot deliver,
 * and a worker derived from it that inherits the signal. Only a create would carry it.
 */
const undeliverableStopDocument = (root: string): LandofileShape =>
  withAppRoot(
    {
      name: "exec-existing",
      agentEnv: false,
      tooling: { probe: { service: "web", cmd: "echo tooling" } },
      services: {
        [ServiceName.make("web")]: {
          type: "python:3.12",
          home: false as const,
          stop_signal: "SIGCHLD",
        },
        [ServiceName.make("worker")]: { from: ServiceName.make("web"), command: ["python", "worker.py"] },
      },
    } satisfies LandofileShape,
    root,
  );

const stopKnobCapabilities = {
  ...TestRuntimeProvider.capabilities,
  composeSpec: "native" as const,
  composeKnobs: { supported: ["stop_signal" as const] },
};

const harness = async (
  fixture: {
    readonly document: (root: string) => LandofileShape;
    readonly capabilities: typeof TestRuntimeProvider.capabilities;
  } = { document, capabilities: withholdingCapabilities },
) => {
  const root = await mkdtemp(join(tmpdir(), "lando-exec-existing-"));
  const calls: CommandSpec[] = [];
  const targets: ExecTarget[] = [];
  const provider = {
    ...makeTestRuntimeProvider(),
    id: providerId,
    capabilities: fixture.capabilities,
    execStream: (target: ExecTarget, spec: CommandSpec) => {
      targets.push(target);
      calls.push(spec);
      return Stream.make({ exitCode: 0 });
    },
  };
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    select: () => Effect.succeed(provider),
    readAppliedPlanStrict: () => Effect.succeed(undefined),
    resolveAppliedPlan: () => Effect.succeed(undefined),
  });
  const global = Schema.decodeUnknownSync(GlobalConfig)({});
  const layer = Layer.mergeAll(
    Layer.succeed(
      LandofileService,
      LandofileService.of({ discover: compileTestLandofile(fixture.document(root), root) }),
    ),
    AppPlannerLayer.layer.pipe(
      Layer.provide(Layer.mergeAll(PluginRegistryLayer.layer, BunFileSystem.layer, pathsServiceLayer())),
    ),
    BunProcessRunner.layer,
    testEnvironmentResolverLayer,
    PrivateFileAccessService.layer,
    ProviderExecToolingEngine.layer.pipe(Layer.provide(testEnvironmentResolverLayer)),
    Layer.succeed(
      ConfigService,
      ConfigService.of({ load: Effect.succeed(global), get: (key) => Effect.succeed(global[key]) }),
    ),
    Layer.succeed(RuntimeProviderRegistry, registry),
    Layer.succeed(HostProviderOverride, providerId),
    makeTestStateStore().layer,
    pathsServiceLayer(),
  );
  return {
    calls,
    targets,
    layer,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
};

test("exec runs in a container the provider's withholding knob did not create", async () => {
  // Given a started app whose provider now withholds deploy.resources from new creates
  const h = await harness();
  try {
    // When
    const result = await Effect.runPromise(
      execApp({ command: ["echo", "hi"] }).pipe(Effect.provide(h.layer)),
    );
    // Then the command reaches the service the plan derived
    expect(result).toMatchObject({ app: "exec-existing", service: "web", command: ["echo", "hi"] });
    expect(h.targets[0]).toMatchObject({ app: "exec-existing", service: "web" });
    expect(h.calls[0]?.command).toEqual(["echo", "hi"]);
  } finally {
    await h.cleanup();
  }
});

test("a tooling task runs in a container the provider's withholding knob did not create", async () => {
  // Given the same started app
  const h = await harness();
  try {
    // When
    const result = await Effect.runPromise(runTooling({ name: "probe" }).pipe(Effect.provide(h.layer)));
    // Then the task runs in its service
    expect(result).toMatchObject({ service: "web", exitCode: 0 });
    expect(h.calls[0]?.command.join(" ")).toContain("echo tooling");
  } finally {
    await h.cleanup();
  }
});

test("logs reads containers the provider's withholding knob did not create", async () => {
  // Given the same started app, whose applied plan is no longer readable
  const h = await harness();
  try {
    // When
    const result = await Effect.runPromise(logsApp({}).pipe(Effect.provide(h.layer)));
    // Then logs names the app instead of failing on the withheld knob
    expect(result.app).toBe("exec-existing");
  } finally {
    await h.cleanup();
  }
});

test("build logs read saved transcripts for an app the provider's withholding knob did not create", async () => {
  // Given the same started app
  const h = await harness();
  try {
    // When
    const result = await Effect.runPromise(buildLogsApp({}).pipe(Effect.provide(h.layer)));
    // Then the saved build output is read instead of failing on the withheld knob
    expect(result.app).toBe("exec-existing");
  } finally {
    await h.cleanup();
  }
});

test("planning for creation still refuses the knob the provider withholds", async () => {
  // Given the same started app
  const h = await harness();
  try {
    // When the plan an activation starts from is resolved
    const result = await Effect.runPromise(
      resolveDesiredAppTarget("live", "create").pipe(Effect.provide(h.layer), Effect.result),
    );
    // Then start, restart, and rebuild still refuse what they cannot create
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CapabilityError", capability: "composeSpec", key: "deploy.resources" },
    });
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.cleanup();
  }
});

test("activation re-plans a target built from an existing-container plan", async () => {
  // Given a plan made for the containers this app already has, against live capabilities
  const h = await harness();
  try {
    // When activation reconciles the target a caller built from it
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const landofile = yield* loadUserLandofile(yield* LandofileService);
        const plan = yield* planLoadedApp(landofile, { capabilities: "live", purpose: "existing" });
        const target = plannedAppTarget(plan, landofile, { capabilities: "live", purpose: "existing" });
        return yield* reconcileAppDataIdentity(target, { capabilities: "live" }).pipe(Effect.result);
      }).pipe(Effect.provide(h.layer)),
    );
    // Then it replans for creation and refuses the withheld knob instead of creating from the plan
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CapabilityError", capability: "composeSpec", key: "deploy.resources" },
    });
  } finally {
    await h.cleanup();
  }
});

const undeliverableStop = { document: undeliverableStopDocument, capabilities: stopKnobCapabilities };

test("exec runs in a supervised service whose stop signal only a create would carry", async () => {
  // Given a started app whose supervised worker now inherits SIGCHLD as its stop signal
  const h = await harness(undeliverableStop);
  try {
    // When
    const result = await Effect.runPromise(
      execApp({ service: "worker", command: ["echo", "ok"] }).pipe(Effect.provide(h.layer)),
    );
    // Then the command reaches the running container
    expect(result).toMatchObject({ app: "exec-existing", service: "worker", command: ["echo", "ok"] });
    expect(h.calls[0]?.command).toEqual(["echo", "ok"]);
  } finally {
    await h.cleanup();
  }
});

test("a tooling task runs in a service whose stop signal only a create would carry", async () => {
  // Given the same started app
  const h = await harness(undeliverableStop);
  try {
    // When
    const result = await Effect.runPromise(runTooling({ name: "probe" }).pipe(Effect.provide(h.layer)));
    // Then the task runs in its service
    expect(result).toMatchObject({ service: "web", exitCode: 0 });
    expect(h.calls[0]?.command.join(" ")).toContain("echo tooling");
  } finally {
    await h.cleanup();
  }
});

test("planning for creation refuses the inherited stop signal at the source's field", async () => {
  // Given the same started app
  const h = await harness(undeliverableStop);
  try {
    // When the plan an activation starts from is resolved
    const result = await Effect.runPromise(
      resolveDesiredAppTarget("live", "create").pipe(Effect.provide(h.layer), Effect.result),
    );
    // Then start, restart, and rebuild refuse it where the author set it
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "LandofileValidationError",
        issues: [expect.objectContaining({ path: ["services", "web", "stop_signal"] })],
      },
    });
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.cleanup();
  }
});
