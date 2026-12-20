import { describe, expect, test } from "bun:test";
import { makeLandoPaths } from "@lando/paths";
import { ManagedFileError, ProviderUnavailableError, ProxyError } from "@lando/sdk/errors";
import { AbsolutePath, type AppPlan, PortablePath } from "@lando/sdk/schema";
import {
  ManagedFileService,
  PathsService,
  RouterService,
  RuntimeProviderRegistry,
  physicalVolumeLockKey,
} from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, type Layer } from "effect";
import type { ResolvedAppTarget } from "../../src/landofile/app-resolution.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { makeUnavailableRouter } from "../../src/subsystems/proxy/api.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import { interruptManagedFileBatch } from "../services/interrupted-managed-file-batch.ts";
import { acceleratedPlan, session } from "./accelerated-start-recovery-support.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

const coordinationKey = "endpoint/data";
const stored: AppPlan = makeAppPlanFixture({
  ...plan,
  services: {
    ...plan.services,
    [web.name]: makeServicePlanFixture({ ...web, dotenv: { file: ".env", values: { DB_HOST: "database" } } }),
  },
  stores: [{ name: "data", kind: "data", scope: "app" }],
  primaryService: plan.primaryService,
});
const lifecycleEvents = new Set([
  "pre-init",
  "post-init",
  "pre-restart",
  "post-restart",
  "pre-rebuild",
  "post-rebuild",
  "pre-stop",
  "post-stop",
  "pre-start",
  "post-start",
]);

type HarnessServices = Layer.Success<ReturnType<typeof makeHarness>["layer"]>;

interface Fault {
  readonly plannedApp?: AppPlan;
  readonly router?: typeof RouterService.Service;
  readonly ensureReady?: Effect.Effect<void, ProviderUnavailableError>;
  readonly volumeOwner?: AbsolutePath;
  readonly divergentTransaction?: boolean;
  readonly dotenvFailure?: ManagedFileError;
}

/** Runs one operation and records the calls an admission step makes that a provider, registry, or subscriber can see. */
const traced = async (
  operation: (
    target: ResolvedAppTarget,
  ) => Effect.Effect<unknown, { readonly _tag: string }, HarnessServices>,
  fault: Fault = {},
) => {
  const trace: string[] = [];
  const mark = (step: string) => {
    if (trace.at(-1) !== step) trace.push(step);
  };
  const plannedApp = fault.plannedApp ?? stored;
  const harness = makeHarness({
    plannedApp,
    providerOverrides: {
      ensureReady: Effect.sync(() => mark("ensureReady")).pipe(
        Effect.andThen(fault.ensureReady ?? Effect.void),
      ),
    },
    onVolumeLock: (key) => {
      if (key === physicalVolumeLockKey(coordinationKey)) mark("volume lock");
    },
    onPublish: (event) =>
      Effect.sync(() => {
        if (lifecycleEvents.has(event._tag)) mark(event._tag);
      }),
    onApply: () => mark("apply"),
    onDestroy: () => mark("halt"),
    onStop: () => mark("stop service"),
    locateVolume: (ref) =>
      Effect.succeed({
        coordinationKey,
        nativeName: ref.store,
        identity: {
          coordinationKey,
          nativeName: ref.store,
          generation: "one",
          ownerRoot: fault.volumeOwner ?? plannedApp.root,
          origin: "created" as const,
        },
      }),
  });
  await interruptManagedFileBatch({
    appRoot: plannedApp.root,
    dataRoot: harness.userDataRoot,
    ...(fault.divergentTransaction === true ? { diverge: true } : {}),
  });
  const registry = harness.runtimeProviderRegistry;
  const error = await Effect.runPromise(
    operation({
      plan: plannedApp,
      root: plannedApp.root,
      app: { kind: "user", id: plannedApp.id, root: plannedApp.root },
    }).pipe(
      Effect.provideService(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          base: registry,
          appliedPlansFor: (root: AbsolutePath) =>
            Effect.sync(() => mark("applied state")).pipe(Effect.andThen(registry.appliedPlansFor(root))),
        }),
      ),
      Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: harness.userDataRoot })),
      Effect.provideService(PrivateFileAccessService, {
        ...ownerOnlyFileAccess,
        verify: (path) => {
          if (path.endsWith("/transaction.json") || path.endsWith("\\transaction.json"))
            mark("transaction check");
          return ownerOnlyFileAccess.verify(path);
        },
      }),
      Effect.provideService(
        ManagedFileService,
        ManagedFileService.of({
          plan: (files) =>
            Effect.sync(() => {
              mark("dotenv");
              return {
                entries: files.map((file) => ({ id: file.id, path: file.path, action: "create" as const })),
              };
            }),
          apply: (files) =>
            fault.dotenvFailure === undefined
              ? Effect.succeed({
                  entries: files.map((file) => ({
                    id: file.id,
                    path: file.path,
                    action: "create" as const,
                  })),
                })
              : Effect.fail(fault.dotenvFailure),
          remove: () => Effect.succeed({ entries: [] }),
        }),
      ),
      fault.router === undefined ? (effect) => effect : Effect.provideService(RouterService, fault.router),
      Effect.provide(harness.layer),
      Effect.match({ onFailure: (failure) => failure._tag, onSuccess: () => undefined }),
    ),
  );
  return { trace, error };
};

// Every operation runs the same admission before its own body: reconcile and placement read
// applied state, the runtime is prepared, volumes are locked, the transaction check runs, the
// plan's dotenv files are reconciled, then init.
const admission = [
  "applied state",
  "ensureReady",
  "volume lock",
  "transaction check",
  "dotenv",
  "pre-init",
  "post-init",
];
// A selected restart or rebuild reads applied state again, after any resume and before init hooks.
const selectedAdmission = [...admission.slice(0, 4), "applied state", ...admission.slice(4)];
const haltAndRelaunch = [
  "applied state",
  "pre-stop",
  "halt",
  "post-stop",
  "ensureReady",
  "pre-start",
  "apply",
  "post-start",
];

const operations = {
  start: (target: ResolvedAppTarget) => startApp({}, target),
  restart: (target: ResolvedAppTarget) => restartApp({}, target),
  rebuild: (target: ResolvedAppTarget) => rebuildApp({}, target),
  "restart --service": (target: ResolvedAppTarget) => restartApp({ services: [web.name] }, target),
  "rebuild --service": (target: ResolvedAppTarget) => rebuildApp({ services: [web.name] }, target),
};

test.each([
  ["start", admission, ["pre-start", "apply", "post-start"]],
  ["restart", admission, ["pre-restart", ...haltAndRelaunch, "post-restart"]],
  ["rebuild", admission, ["pre-rebuild", ...haltAndRelaunch, "post-rebuild"]],
  ["restart --service", selectedAdmission, ["pre-restart", "stop service", "apply", "post-restart"]],
  ["rebuild --service", selectedAdmission, ["pre-rebuild", "stop service", "apply", "post-rebuild"]],
] as const)("%s runs the shared admission and then its own body", async (name, admitted, body) => {
  const { trace, error } = await traced(operations[name]);

  expect(error).toBeUndefined();
  expect(trace).toEqual([...admitted, ...body]);
});

const routed: AppPlan = makeAppPlanFixture({
  ...stored,
  routes: [
    {
      hostname: "web.test",
      priority: 2,
      scheme: "https",
      service: web.name,
      endpoint: 3000,
      backend: { service: web.name, protocol: "http", port: 3000 },
    },
  ],
  primaryService: stored.primaryService,
});
const invalidOverlay: AppPlan = makeAppPlanFixture({
  ...stored,
  services: {
    [web.name]: makeServicePlanFixture({
      ...web,
      extensions: { "@lando/core/service-features": { featureIds: ["lando.host-proxy"] } },
      mounts: [
        {
          type: "bind",
          source: "/authored",
          target: PortablePath.make("/usr/local/bin/lando"),
          readOnly: true,
          realization: "passthrough",
          origin: "authored",
        },
      ],
    }),
  },
  primaryService: stored.primaryService,
});
const unknownEngine: AppPlan = makeAppPlanFixture({
  ...acceleratedPlan,
  stores: stored.stores,
  fileSync: [{ engineId: "missing", session }],
  primaryService: acceleratedPlan.primaryService,
});
const unavailable = new ProviderUnavailableError({
  providerId: String(stored.provider),
  operation: "ensureReady",
  message: "The runtime cannot start.",
  remediation: "Run lando setup.",
});

// Each row fails one admission step and lists the observable steps that ran first.
const refusals: ReadonlyArray<readonly [step: string, fault: Fault, error: string, ranFirst: string[]]> = [
  [
    "an unselectable router",
    {
      plannedApp: routed,
      router: makeUnavailableRouter(
        new ProxyError({ proxyId: "missing", message: "Unavailable", remediation: "Select a router." }),
      ),
    },
    "ProxySetupError",
    ["applied state"],
  ],
  [
    "a file-sync engine that is not installed",
    { plannedApp: unknownEngine },
    "FileSyncStartError",
    ["applied state"],
  ],
  [
    "an invalid overlay",
    { plannedApp: invalidOverlay },
    "HostProxyTransportUnavailableError",
    ["applied state"],
  ],
  [
    "a runtime that cannot be prepared",
    { ensureReady: Effect.fail(unavailable) },
    "ProviderUnavailableError",
    ["applied state", "ensureReady"],
  ],
  [
    "a volume another app owns",
    { volumeOwner: AbsolutePath.make(`${stored.root}/other`) },
    "VolumeOperationError",
    ["applied state", "ensureReady"],
  ],
  [
    "a dotenv block whose markers are malformed",
    {
      dotenvFailure: new ManagedFileError({
        reason: "conflict",
        operation: "apply",
        path: ".env",
        remediation: "Delete the lando:dotenv lines and run the command again.",
      }),
    },
    "ManagedFileError",
    ["applied state", "ensureReady", "volume lock", "transaction check", "dotenv"],
  ],
  [
    "a divergent managed-file transaction",
    { divergentTransaction: true },
    "ManagedFileTransactionError",
    ["applied state", "ensureReady", "volume lock", "transaction check"],
  ],
];

describe.each(["start", "restart", "rebuild"] as const)("%s admission", (name) => {
  test.each(refusals)("refuses %s before any later step", async (_step, fault, error, ranFirst) => {
    const result = await traced(operations[name], fault);

    expect(result.error).toBe(error);
    expect(result.trace).toEqual(ranFirst);
  });
});
