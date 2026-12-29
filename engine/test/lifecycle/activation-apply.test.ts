import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { sha256Hex } from "@lando/sdk/digest";
import { CaError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type AppPlanBase,
  ServiceName,
  type VolumeIdentity,
  landoServiceStoreName,
} from "@lando/sdk/schema";
import { EnvironmentValueResolver, StateStore } from "@lando/sdk/services";
import { TEST_CERTIFICATES, TestRuntimeProvider } from "@lando/sdk/test";
import { volumeInitialization } from "@lando/state-store/volume-initialization";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { Effect } from "effect";
import { applyActivation } from "../../src/lifecycle/activation-apply.ts";
import { HostMountPoints } from "../../src/lifecycle/host-mount-points.ts";
import { routeOwnerFromPlan } from "../../src/lifecycle/route-owner.ts";
import { prepareRouteUrlBindings } from "../../src/lifecycle/route-url-bindings.ts";
import {
  localCaCertificatePath,
  serviceCertificatePaths,
} from "../../src/lifecycle/service-certificate-paths.ts";
import {
  prepareServiceCertificates,
  stampPreparedCertificates,
} from "../../src/lifecycle/service-certificates.ts";
import { withLocalCaTrust } from "../../src/planner/local-ca-trust.ts";
import { prepareProvider } from "../../src/providers/prepared.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import { EventPublicationObserver, layer as eventLayer } from "../../src/services/event-service.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { approvedProjectsLayer } from "../approved-secrets.ts";
import { web } from "../operations/start-progress-topology-support.ts";
import { refusalCases, resolvingProvider, session, unusedResolver } from "./activation-apply-support.ts";
import { publicUrlRouter, urlReadingPlan } from "./route-url-fixture.ts";
import {
  basePlan,
  leafBind,
  planWithCertificate,
  service,
  withHarness,
} from "./service-certificates-support.ts";

test("activation stamps both prepared binds without changing recorded or completion plans", async () => {
  await withHarness(async (harness) => {
    const { plan } = planWithCertificate(harness.certsDir);
    const { certificates } = await Effect.runPromise(harness.run(plan));
    const applied: AppPlan[] = [];
    const recordedPlan = { ...plan, name: "recorded" };
    const completionPlan = { ...plan, name: "completion" };
    const forwarded: (AppPlanBase | undefined)[] = [];
    const provider = await Effect.runPromise(
      prepareProvider({
        ...TestRuntimeProvider,
        apply: (plan, options) =>
          Effect.sync(() => {
            applied.push(plan);
            forwarded.push(options.recordedPlan, options.completionPlan);
            return { changed: true };
          }),
      }),
    );

    await Effect.runPromise(
      applyActivation({
        provider,
        plan,
        certificates,
        reconcile: false,
        environment: session,
        recordedPlan,
        completionPlan,
      }).pipe(
        Effect.provideService(EnvironmentValueResolver, unusedResolver),
        Effect.provideService(StateStore, makeTestStateStore().service),
        Effect.provide(HostMountPoints.layer),
      ),
    );

    const identity = sha256Hex(TEST_CERTIFICATES.service.certificate);
    expect(
      applied[0]?.services[ServiceName.make("web")]?.mounts.map((mount) =>
        mount.type === "bind" ? mount.sourceIdentity : undefined,
      ),
    ).toEqual([identity, identity]);
    expect(applied[0]?.services[ServiceName.make("custom")]).toBe(plan.services[ServiceName.make("custom")]);
    expect(forwarded[0]).toBe(recordedPlan);
    expect(forwarded[1]).toBe(completionPlan);
  });
});

test("activation applies the local root copy's identity to every service that binds it", async () => {
  await withHarness(async (harness) => {
    const draft = basePlan([service("web"), service("db")]);
    const source = localCaCertificatePath(harness.certsDir, routeOwnerFromPlan(draft).ownerKey);
    const plan = basePlan(
      Object.values(draft.services).map((entry) => withLocalCaTrust(entry, source, "lando")),
    );
    const { certificates } = await Effect.runPromise(harness.run(plan));
    const applied: AppPlan[] = [];
    const provider = await Effect.runPromise(
      prepareProvider({
        ...TestRuntimeProvider,
        apply: (plan) =>
          Effect.sync(() => {
            applied.push(plan);
            return { changed: true };
          }),
      }),
    );

    await Effect.runPromise(
      applyActivation({ provider, plan, certificates, reconcile: false, environment: session }).pipe(
        Effect.provideService(EnvironmentValueResolver, unusedResolver),
        Effect.provideService(StateStore, makeTestStateStore().service),
        Effect.provide(HostMountPoints.layer),
      ),
    );

    const identity = sha256Hex(TEST_CERTIFICATES.rootA);
    expect(
      Object.values(applied[0]?.services ?? {}).map((entry) =>
        entry.mounts.map((mount) => (mount.type === "bind" ? mount.sourceIdentity : undefined)),
      ),
    ).toEqual([[identity], [identity]]);
  });
});

test("activation reports provider advisories once per command, before the provider applies", async () => {
  await withHarness(async (harness) => {
    const { plan } = planWithCertificate(harness.certsDir);
    const { certificates } = await Effect.runPromise(harness.run(plan));
    const advisory = {
      code: "LANDO_TEST_ENGINE_ADVISORY",
      message: "This engine cannot run commands in containers.",
      remediation: "Upgrade the engine.",
      context: { engineVersion: "1.0.0" },
    };
    const calls: string[] = [];
    const provider = await Effect.runPromise(
      prepareProvider({
        ...TestRuntimeProvider,
        advisories: [advisory],
        apply: () =>
          Effect.sync(() => {
            calls.push("apply");
            return { changed: true };
          }),
      }),
    );
    const warnings = makeCommandWarnings();
    const activate = applyActivation({
      provider,
      plan,
      certificates,
      reconcile: false,
      environment: session,
    });

    await Effect.runPromise(
      Effect.andThen(activate, activate).pipe(
        Effect.provideService(EnvironmentValueResolver, unusedResolver),
        Effect.provideService(StateStore, makeTestStateStore().service),
        Effect.provideService(CommandWarnings, CommandWarnings.of(warnings)),
        Effect.provideService(EventPublicationObserver, (event) =>
          Effect.sync(() => void calls.push(event._tag)),
        ),
        Effect.provide(eventLayer),
        Effect.provide(HostMountPoints.layer),
      ),
    );

    expect(await Effect.runPromise(warnings.list)).toEqual([advisory]);
    expect(calls).toEqual(["message.warn", "apply", "apply"]);
  });
});

test.each(refusalCases)(
  "activation refuses a mismatched $name before sessions, callbacks, or apply",
  async ({ change }) => {
    await withHarness(async (harness) => {
      const { plan } = planWithCertificate(harness.certsDir);
      const { certificates } = await Effect.runPromise(harness.run(plan));
      const calls: string[] = [];
      const provider = await Effect.runPromise(
        prepareProvider({
          ...TestRuntimeProvider,
          apply: () =>
            Effect.sync(() => {
              calls.push("apply");
              return { changed: true };
            }),
        }),
      );

      const error = await Effect.runPromise(
        applyActivation({
          provider,
          plan: change(plan),
          certificates,
          reconcile: false,
          beforeApply: Effect.sync(() => void calls.push("before")),
        }).pipe(
          Effect.provideService(EnvironmentValueResolver, {
            openSession: () =>
              Effect.sync(() => {
                calls.push("open");
                return session;
              }),
          }),
          Effect.provide(HostMountPoints.layer),
          Effect.provideService(StateStore, makeTestStateStore().service),
          Effect.flip,
        ),
      );

      expect(error._tag).toBe("CaError");
      expect(calls).toEqual([]);
    });
  },
);

test("certificate proof accepts a subset and SAN sets with different order and duplicate entries", async () => {
  await withHarness(async (harness) => {
    const { plan } = planWithCertificate(harness.certsDir);
    const web = plan.services[ServiceName.make("web")];
    if (web?.certs === undefined) throw new TypeError("Missing fixture request");
    const api = serviceCertificatePaths(harness.certsDir, routeOwnerFromPlan(plan).ownerKey, "api");
    const prepared = await Effect.runPromise(
      harness.run({
        ...plan,
        services: {
          ...plan.services,
          [ServiceName.make("api")]: {
            ...service("api"),
            certs: web.certs,
            mounts: [leafBind(api.certPath, "/api.crt"), leafBind(api.keyPath, "/api.key")],
          },
        },
      }),
    );
    const preparedWeb = prepared.plan.services[web.name];
    if (preparedWeb === undefined) throw new TypeError("Missing prepared fixture service");
    const selected = {
      ...prepared.plan,
      services: {
        [web.name]: {
          ...preparedWeb,
          certs: { ...web.certs, sans: [...web.certs.sans].reverse().concat(web.certs.sans) },
        },
      },
    };

    const stamped = await Effect.runPromise(stampPreparedCertificates(selected, prepared.certificates));

    expect(stamped).toEqual(selected);
  });
});

test("activation opens and closes a lazy session around admission and provider apply", async () => {
  const plan = {
    ...basePlan([
      { ...service("web"), environment: { TOKEN: { _tag: "SecretRef", reference: "API_TOKEN" } } },
    ]),
    root: AbsolutePath.make(realpathSync(tmpdir())),
  };
  const { certificates } = await Effect.runPromise(prepareServiceCertificates(plan));
  const calls: string[] = [];
  const hostMountPoints = HostMountPoints.of({
    prepare: () => Effect.sync(() => void calls.push("prepare")),
  });
  let environment: Readonly<Record<string, string>> | undefined;
  const resolver = EnvironmentValueResolver.of({
    openSession: () =>
      Effect.gen(function* () {
        calls.push("open");
        yield* Effect.addFinalizer(() => Effect.sync(() => void calls.push("close")));
        return {
          resolveSecretFiles: () => Effect.succeed([]),
          resolveBuildSecrets: () => Effect.succeed([]),
          resolveEnvironment: () =>
            Effect.sync(() => {
              calls.push("resolve");
              return { TOKEN: "resolved" };
            }),
        };
      }),
  });
  const provider = await Effect.runPromise(
    resolvingProvider(calls, (value) => {
      environment = value;
    }),
  );

  await Effect.runPromise(
    applyActivation({
      provider,
      plan,
      certificates,
      reconcile: false,
      beforeApply: Effect.sync(() => void calls.push("before")),
    }).pipe(
      Effect.provide(approvedProjectsLayer),
      Effect.provideService(EnvironmentValueResolver, resolver),
      Effect.provideService(StateStore, makeTestStateStore().service),
      Effect.provideService(HostMountPoints, hostMountPoints),
    ),
  );

  expect(calls).toEqual(["open", "before", "prepare", "apply", "resolve", "close"]);
  expect(environment).toEqual({ TOKEN: "resolved" });
});

test("activation uses a supplied environment session without opening another", async () => {
  const plan = basePlan([service("web")]);
  const { certificates } = await Effect.runPromise(prepareServiceCertificates(plan));
  let environment: Readonly<Record<string, string>> | undefined;
  const provider = await Effect.runPromise(
    resolvingProvider([], (value) => {
      environment = value;
    }),
  );

  await Effect.runPromise(
    applyActivation({ provider, plan, certificates, reconcile: false, environment: session }).pipe(
      Effect.provideService(EnvironmentValueResolver, unusedResolver),
      Effect.provideService(StateStore, makeTestStateStore().service),
      Effect.provide(HostMountPoints.layer),
    ),
  );

  expect(environment).toEqual({ TOKEN: "resolved" });
});

test.each([true, false])("requires a route proof before apply (prepared: %j)", async (prepared) => {
  const plan = urlReadingPlan;
  const publicationRouter = publicUrlRouter();
  const applied: { environment: unknown; recorded: unknown }[] = [];
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const provider = yield* prepareProvider({
        ...TestRuntimeProvider,
        apply: (concrete, options) =>
          Effect.sync(() => {
            applied.push({
              environment: concrete.services[web.name]?.environment,
              recorded: options.recordedPlan,
            });
            return { changed: true };
          }),
      });
      const { certificates } = yield* prepareServiceCertificates(plan);
      const routeUrls = prepared
        ? yield* prepareRouteUrlBindings({
            plan,
            routes: plan.routes,
            router: {
              ...publicationRouter,
              routeAuthorities: (routes) =>
                routes.some((route) => route.hostname === "earlier.test")
                  ? publicationRouter.applyRoutes(routes, routeOwnerFromPlan(plan)).pipe(
                      Effect.map(({ authorities }) => authorities),
                      Effect.orDie,
                    )
                  : Effect.succeed([]),
            },
          })
        : undefined;
      return yield* applyActivation({
        plan,
        provider,
        certificates,
        routeUrls,
        environment: session,
        reconcile: false,
      });
    }).pipe(
      Effect.provideService(EnvironmentValueResolver, unusedResolver),
      Effect.provideService(StateStore, makeTestStateStore().service),
      Effect.provide(HostMountPoints.layer),
      Effect.result,
    ),
  );
  if (prepared) {
    expect(result).toMatchObject({ _tag: "Success" });
    expect(applied).toEqual([
      {
        environment: { APP_URL: "https://web.test:8443/app" },
        recorded: {
          ...plan,
          services: {
            ...plan.services,
            [web.name]: {
              ...plan.services[web.name],
              extensions: {
                ...plan.services[web.name]?.extensions,
                "@lando/engine/realized-route-urls": { web: "https://web.test:8443/app" },
              },
            },
          },
        },
      },
    ]);
  } else {
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "RouteUrlBindingError", reason: "router-unsupported", service: web.name },
    });
    expect(applied).toEqual([]);
  }
});

test("route URL preparation rejects a selectable router without authority support", async () => {
  const { routeAuthorities: _routeAuthorities, ...routerWithoutAuthorities } = publicUrlRouter();
  const result = await Effect.runPromise(
    prepareRouteUrlBindings({
      plan: urlReadingPlan,
      routes: urlReadingPlan.routes,
      router: routerWithoutAuthorities,
    }).pipe(Effect.result),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "RouteUrlBindingError", reason: "router-unsupported", service: web.name },
  });
});

// The global app's plugin-declared stores (for example the SSH agent's) carry no global-app name,
// so the global plan, not the name, must rank them above the user app's held keys.
test.each([
  { label: "derived global-app name", nativeName: landoServiceStoreName("global", "database", "data") },
  { label: "plugin-declared name", nativeName: "lando-ssh-agent" },
])(
  "nested global apply records a creation receipt under a lexically later user data hold ($label)",
  async ({ nativeName }) => {
    const plan = {
      ...basePlan([]),
      id: AppId.make("global"),
      stores: [{ name: nativeName, scope: "service" as const, kind: "data" as const }],
    };
    const { certificates } = await Effect.runPromise(prepareServiceCertificates(plan));
    const stateStore = makeTestStateStore();
    const identity: VolumeIdentity = {
      coordinationKey: JSON.stringify(["endpoint:test", nativeName]),
      nativeName,
      generation: "first",
      ownerRoot: plan.root,
      origin: "created",
    };
    const provider = await Effect.runPromise(
      prepareProvider({
        ...TestRuntimeProvider,
        locateVolume: () =>
          Effect.succeed({
            coordinationKey: identity.coordinationKey,
            nativeName: identity.nativeName,
            identity,
          }),
        apply: (_plan, options) =>
          Effect.gen(function* () {
            if (options.onVolumeCreated === undefined) return yield* Effect.die("Missing creation recorder");
            yield* options.onVolumeCreated(identity);
            return { changed: true };
          }),
      }),
    );

    const userStore = landoServiceStoreName("zeta", "database", "data");
    await Effect.runPromise(
      withPhysicalVolumeLock(
        stateStore.service,
        { key: JSON.stringify(["endpoint:test", userStore]), name: userStore },
        applyActivation({ provider, plan, certificates, reconcile: false, environment: session }).pipe(
          Effect.provideService(StateStore, stateStore.service),
          Effect.provideService(EnvironmentValueResolver, unusedResolver),
          Effect.provide(HostMountPoints.layer),
        ),
      ),
    );

    const initialization = await Effect.runPromise(volumeInitialization(stateStore.service, identity));
    expect(await Effect.runPromise(initialization.begin("seed"))).toBe(true);
  },
);

test("activation preserves a before-apply failure and never calls the provider", async () => {
  const plan = basePlan([]);
  const { certificates } = await Effect.runPromise(prepareServiceCertificates(plan));
  const provider = await Effect.runPromise(
    prepareProvider({ ...TestRuntimeProvider, apply: () => Effect.die("Unexpected apply") }),
  );

  const error = await Effect.runPromise(
    applyActivation({
      provider,
      plan,
      certificates,
      reconcile: false,
      environment: session,
      beforeApply: Effect.fail(new CaError({ caId: "admission", message: "Refused", remediation: "Retry." })),
    }).pipe(
      Effect.provideService(EnvironmentValueResolver, unusedResolver),
      Effect.provideService(StateStore, makeTestStateStore().service),
      Effect.provide(HostMountPoints.layer),
      Effect.flip,
    ),
  );

  expect(error).toMatchObject({ _tag: "CaError", caId: "admission" });
});
