import { expect, test } from "bun:test";
import { ProxyError } from "@lando/sdk/errors";
import { ServiceName, landoOwnedNetworkNames } from "@lando/sdk/schema";
import { AppPlanner, GlobalAppService, RouterService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect } from "effect";
import { ensureGlobalServicesRunning } from "../../src/operations/ensure-global-services.ts";
import { globalRebuild } from "../../src/operations/global-rebuild.ts";
import { globalRestart } from "../../src/operations/global-restart.ts";
import { globalStart } from "../../src/operations/global-start.ts";
import { makeUnavailableRouter } from "../../src/subsystems/proxy/api.ts";
import { operations, owner, withStorage } from "./global-activation-storage-support.ts";
import { makeHarness } from "./start-progress-topology-support.ts";

test.each(operations)("$name establishes fresh storage before lifecycle hooks", async ({ name, run }) => {
  const f = withStorage("fresh");
  await Effect.runPromise(
    run().pipe(Effect.provideService(RuntimeProviderRegistry, f.registry), Effect.provide(f.harness.layer)),
  );
  expect(f.calls.filter((call) => call === "initialize")).toEqual(["initialize"]);
  expect(f.hooks).toEqual([
    {
      tag: name === "rebuild" ? "pre-global-rebuild" : "pre-global-start",
      fingerprint: owner.fingerprint,
    },
  ]);
  expect(f.harness.globalAdmission.appliedPlan()?.services).toHaveProperty("mail");
  if (name === "rebuild") {
    expect(
      f.harness.events.filter(({ _tag }) => _tag.endsWith("global-rebuild")).map(({ _tag }) => _tag),
    ).toEqual(["pre-global-rebuild", "post-global-rebuild"]);
  }
});

test("rebuild without a record removes only label-proven containers before building", async () => {
  const f = withStorage("fresh", ["mail"], "observed");
  await Effect.runPromise(
    globalRebuild().pipe(
      Effect.provideService(RuntimeProviderRegistry, f.registry),
      Effect.provide(f.harness.layer),
    ),
  );
  expect(f.calls).toEqual(["start runtime", "remove owned-mail", "build"]);
  expect([...f.observed.keys()]).toEqual(["unproven-mail"]);
});

test("rebuild without an applied record still tears down an inventory-backed realization", async () => {
  const f = withStorage("fresh", ["mail"], "inventory");
  await Effect.runPromise(
    globalRebuild().pipe(
      Effect.provideService(RuntimeProviderRegistry, f.registry),
      Effect.provide(f.harness.layer),
    ),
  );
  expect(f.calls).toEqual(["start runtime", "bringDown", "build"]);
});

test("rebuild without an applied record tears down regenerated services and networks on an ordinary provider", async () => {
  const removed: Array<{
    services: string[];
    networks: readonly string[];
    containers: string;
    volumes: boolean | undefined;
    removeState: boolean | undefined;
  }> = [];
  const harness = makeHarness({
    globalServiceIds: ["mail"],
    onDestroy: ({ plan }, options) => {
      if (plan === undefined) throw new Error("Expected a planful teardown.");
      removed.push({
        services: Object.keys(plan.services),
        networks: landoOwnedNetworkNames(plan),
        containers: options.containers,
        volumes: options.volumes,
        removeState: options.removeState,
      });
    },
  });
  const plan = {
    ...harness.globalAdmission.globalPlan,
    networking: {
      perAppBridge: null,
      authoredNetworks: [
        {
          key: "mail",
          name: "lando-global-mail",
          external: false,
          driver: "bridge",
          members: { [ServiceName.make("mail")]: { aliases: [] } },
        },
      ],
    },
  } satisfies typeof harness.globalAdmission.globalPlan;
  await Effect.runPromise(
    globalRebuild().pipe(
      Effect.provideService(AppPlanner, { plan: () => Effect.succeed(plan) }),
      Effect.provide(harness.layer),
    ),
  );
  expect(removed).toEqual([
    {
      services: ["mail"],
      networks: ["lando-global-mail"],
      containers: "remove",
      volumes: false,
      removeState: false,
    },
  ]);
});

test.each(operations)("$name proves an idle owner's storage before hooks", async ({ name, run }) => {
  const f = withStorage("idle owner");
  await Effect.runPromise(
    run().pipe(Effect.provideService(RuntimeProviderRegistry, f.registry), Effect.provide(f.harness.layer)),
  );
  expect(f.calls.filter((call) => call === "initialize" || call === "start runtime")).toEqual([
    "start runtime",
  ]);
  if (name === "rebuild") expect(f.calls).toEqual(["start runtime", "bringDown", "build"]);
  expect(f.hooks).toEqual(
    (name === "restart"
      ? ["pre-global-stop", "pre-global-start"]
      : [name === "rebuild" ? "pre-global-rebuild" : "pre-global-start"]
    ).map((tag) => ({ tag, fingerprint: owner.fingerprint })),
  );
});

test.each(
  operations.flatMap(({ name, run }) =>
    (["idle foreign", "idle missing", "unbound"] as const).map((placement) => ({ name, run, placement })),
  ),
)("$name refuses $placement storage before hooks or native writes", async ({ run, placement }) => {
  const f = withStorage(placement);
  const { result, distExists } = await Effect.runPromise(
    Effect.gen(function* () {
      const result = yield* Effect.result(run());
      const { distLandofile } = yield* (yield* GlobalAppService).paths;
      const distExists = yield* Effect.promise(() => Bun.file(distLandofile).exists());
      return { result, distExists };
    }).pipe(Effect.provideService(RuntimeProviderRegistry, f.registry), Effect.provide(f.harness.layer)),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "AppPlacementError" } });
  expect(f.calls).toEqual(placement === "unbound" ? [] : ["start runtime"]);
  expect(f.hooks).toEqual([]);
  expect(f.harness.globalAdmission.appliedPlan()).toBeUndefined();
  expect(distExists).toBe(false);
});

test("route-only rebuild does not prepare or initialize storage", async () => {
  const f = withStorage("fresh", []);
  const result = await Effect.runPromise(
    globalRebuild().pipe(
      Effect.provideService(RuntimeProviderRegistry, f.registry),
      Effect.provide(f.harness.layer),
    ),
  );
  expect(result.servicesRebuilt).toEqual([]);
  expect(f.calls).toEqual([]);
  expect(f.hooks).toEqual([]);
});

test("cold ensure of a missing service emits only the pre event and leaves fresh storage untouched", async () => {
  const f = withStorage("fresh");
  const result = await Effect.runPromise(
    ensureGlobalServicesRunning({ services: ["missing"] }).pipe(
      Effect.result,
      Effect.provideService(RuntimeProviderRegistry, f.registry),
      Effect.provide(f.harness.layer),
    ),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "GlobalServiceMissingError" } });
  expect(f.harness.events.map(({ _tag }) => _tag).filter((tag) => tag.endsWith("global-start"))).toEqual([
    "pre-global-start",
  ]);
  expect(f.calls).toEqual([]);
});

test.each(["fresh", "idle owner"] as const)(
  "an invalid explicit selection does not wake or initialize %s storage",
  async (placement) => {
    const f = withStorage(placement);
    const result = await Effect.runPromise(
      globalStart({ services: ["missing"] }).pipe(
        Effect.result,
        Effect.provideService(RuntimeProviderRegistry, f.registry),
        Effect.provide(f.harness.layer),
      ),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ToolingExecError" } });
    expect(f.calls).toEqual([]);
    expect(f.hooks).toEqual([]);
  },
);

test("cold ensure of a missing service does not publish its pre event on unverified storage", async () => {
  const f = withStorage("idle foreign");
  const result = await Effect.runPromise(
    ensureGlobalServicesRunning({ services: ["missing"] }).pipe(
      Effect.result,
      Effect.provideService(RuntimeProviderRegistry, f.registry),
      Effect.provide(f.harness.layer),
    ),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "AppPlacementError" } });
  expect(f.calls).toEqual([]);
  expect(f.hooks).toEqual([]);
});

test("an unavailable router refuses a routed start without waking its idle bound provider", async () => {
  const f = withStorage("idle owner");
  const mail = ServiceName.make("mail");
  const plan = {
    ...f.harness.globalAdmission.globalPlan,
    router: { enabled: true },
    routes: [
      {
        hostname: "mail.lndo.site",
        priority: 2,
        scheme: "http",
        service: mail,
        endpoint: 8025,
        backend: { service: mail, protocol: "http", port: 8025 },
      },
    ],
  } satisfies typeof f.harness.globalAdmission.globalPlan;
  const router = makeUnavailableRouter(
    new ProxyError({ proxyId: "missing", message: "Router missing.", remediation: "Install a router." }),
  );
  const result = await Effect.runPromise(
    globalStart().pipe(
      Effect.result,
      Effect.provideService(RuntimeProviderRegistry, f.registry),
      Effect.provideService(AppPlanner, { plan: () => Effect.succeed(plan) }),
      Effect.provideService(RouterService, router),
      Effect.provide(f.harness.layer),
    ),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ProxySetupError" } });
  expect(f.calls).toEqual([]);
  expect(f.hooks).toEqual([]);
});

test("restart rechecks bound storage before start hooks when the store changes during halt", async () => {
  const f = withStorage("moves after halt");
  const result = await Effect.runPromise(
    globalRestart().pipe(
      Effect.result,
      Effect.provideService(RuntimeProviderRegistry, f.registry),
      Effect.provide(f.harness.layer),
    ),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "AppPlacementError" } });
  expect(f.hooks).toEqual([{ tag: "pre-global-stop", fingerprint: owner.fingerprint }]);
  expect(f.calls).not.toContain("build");
  expect(f.harness.globalAdmission.appliedPlan()).toBeUndefined();
});
