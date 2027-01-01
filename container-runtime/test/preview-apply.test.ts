import { describe, expect, test } from "bun:test";
import { ExecutionPolicyError } from "@lando/sdk/errors";
import {
  AGENT_SOCKET_CONTAINER_DIR,
  AbsolutePath,
  AppId,
  type AppPlan,
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  LANDO_DATA_ROOT_LABEL,
  PortNumber,
  PortablePath,
  ProviderId,
  type RouteText,
  SSH_AGENT_SOCKET_NAME,
  type SecretFilePlan,
  SecretReference,
  type ServiceChangeFact,
  ServiceName,
  type ServicePlan,
  appIdentityKey,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import type { PreviewApplyOptions, ServiceChange } from "@lando/sdk/services";
import { TestRuntimeProvider, makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Redacted } from "effect";
import { assembleContainerRuntimeProvider } from "../src/container-provider.ts";
import { environmentSettingsExtension } from "../src/create-fingerprint.ts";
import {
  dockerLifecycleDialect,
  dockerPullDialect,
  libpodLifecycleDialect,
  libpodPullDialect,
} from "../src/dialect.ts";
import { CREATE_CONFIG_LABEL, HOST_PROXY_TRANSPORT_EXTENSION_KEY } from "../src/labels.ts";
import { serviceContainerName } from "../src/plan.ts";
import { podmanVolumeCreationLabels, previewBringUp } from "../src/podman/bring-up.ts";
import { makePodmanStorageIdentity } from "../src/podman/storage-identity.ts";
import { noPlanErrorFactory } from "../src/provider-assembly.ts";
import { fixtureHelperOptions } from "./support/exec-supervision.ts";
import type { FakeEngine } from "./support/fake-engine.ts";
import { replacementStorageUuid, storageMarker, storageMarkerName } from "./support/fake-engine-assets.ts";
import { type Seed, seededEngine as engineFor } from "./support/seeded-engine.ts";
import { bringUp } from "./support/service-creation.ts";

const provider = ProviderId.make("podman");
const web = ServiceName.make("web");
const job = ServiceName.make("web-prepare");
const root = AbsolutePath.make("/tmp/preview-app");
const target = PortablePath.make("/run/secrets/token");
const ctx = { providerId: provider, env: {}, remediation: "Retry." };
const TOKEN: SecretFilePlan = {
  name: "token",
  target,
  uid: 0,
  gid: 0,
  mode: 0o444,
  source: { kind: "environment", variable: "TOKEN" },
};

const service = (overrides: Partial<ServicePlan> = {}): ServicePlan =>
  makeServicePlanFixture({
    name: web,
    type: "generic",
    provider,
    artifact: { kind: "ref", ref: "fixture" },
    command: ["serve"],
    ...overrides,
  });
/** Variables a service's own settings gave it, recorded as the planner records them. */
const settingVariables = (environment: ServicePlan["environment"]) => ({
  environment,
  extensions: environmentSettingsExtension(Object.keys(environment)),
});
const prepareJob = service({
  name: job,
  extensions: { [BUILD_PREPARE_JOB_EXTENSION_KEY]: { consumer: web, digest: "steps" } },
});
const appWith = (services: ReadonlyArray<ServicePlan>, dataRoot = false): AppPlan =>
  makeExecutableAppPlanFixture({
    id: AppId.make("preview-app"),
    slug: "preview-app",
    root,
    provider,
    ...(dataRoot
      ? {
          identity: {
            appRoot: root,
            ownerKey: appIdentityKey("owner", root),
            dataRoot: AbsolutePath.make("/data/local"),
          },
        }
      : {}),
    services: Object.fromEntries(services.map((planned) => [planned.name, planned])),
    networking: { perAppBridge: { name: "preview-network", driver: "bridge" } },
    primaryService: undefined,
  });

const content = (value: string) => [
  { target, uid: 0, gid: 0, mode: 0o444, content: Redacted.make(new TextEncoder().encode(value)) },
];

const preview = (
  plan: AppPlan,
  { api }: ReturnType<typeof engineFor>,
  options: Partial<PreviewApplyOptions> = {},
  bringUpOptions: Partial<Parameters<typeof previewBringUp>[1]> = {},
) => {
  const { reconcile = false, ...rest } = options;
  return Effect.runPromise(
    previewBringUp(plan, { ...fixtureHelperOptions, api, ctx, reconcile, ...bringUpOptions }, rest),
  );
};

const actionOf = (change: ServiceChange | undefined): unknown =>
  change === undefined
    ? undefined
    : change.action === "replace"
      ? { action: "replaced", reason: change.reason }
      : {
          action: { keep: "kept", start: "started", create: "created", undecided: "undecided" }[
            change.action
          ],
        };

const planned = service();
const withToken = service({ secretFiles: [TOKEN] });

const previewProvider = (
  { api }: ReturnType<typeof engineFor>,
  plan: AppPlan,
  backend: "podman" | "docker",
) => {
  const providerCtx = { ...ctx, providerId: plan.provider };
  const podmanStorage =
    backend === "podman" ? makePodmanStorageIdentity(api, "unix:///preview.sock", providerCtx) : undefined;
  const engineDialect = backend === "podman" ? libpodLifecycleDialect : dockerLifecycleDialect;
  const memory = makeTestStateStore().service;
  let recorded: ReturnType<typeof appliedPlanRecord> | undefined;
  const { operations } = assembleContainerRuntimeProvider({
    providerId: plan.provider,
    providerName: backend,
    platform: "linux",
    ctx: providerCtx,
    api,
    ...(podmanStorage === undefined ? {} : { podmanStorage }),
    ...fixtureHelperOptions,
    capabilities: {
      ...TestRuntimeProvider.capabilities,
      hostProxy: { containerTargets: [fixtureHelperOptions.helperTarget] },
    },
    dialect: {
      lifecycle: engineDialect,
      pull: backend === "podman" ? libpodPullDialect : dockerPullDialect,
      wait: engineDialect.wait,
      volumeCreationLabels: podmanVolumeCreationLabels,
    },
    appliedState: {
      store: {
        ...makePluginStateStore(memory, AbsolutePath.make("/preview-state"), {
          enforce: async () => undefined,
          verify: async () => undefined,
        }),
        withLock: memory.withLock,
      },
      load: () => Effect.sync(() => recorded),
      persist: (_store, next) =>
        Effect.sync(() => {
          recorded = next;
        }),
      remove: () =>
        Effect.sync(() => {
          recorded = undefined;
        }),
      noPlanError: noPlanErrorFactory({ ...providerCtx, implementer: backend }),
    },
  });
  return {
    operations,
    remember: (plan: AppPlan) =>
      Effect.gen(function* () {
        const identity = yield* podmanStorage?.read() ?? Effect.succeed(undefined);
        recorded = {
          ...appliedPlanRecord(plan),
          ...(identity === undefined ? {} : { engineIdentity: identity }),
        };
      }),
  };
};

test.each(["matching marker", "foreign marker", "missing marker", "Docker"] as const)(
  "provider preview of a previously adopted container with %s",
  async (placement) => {
    const backend = placement === "Docker" ? "docker" : "podman";
    const provider = ProviderId.make(backend);
    const service = { ...planned, provider };
    const desired = { ...appWith([service], true), provider };
    const { identity: _identity, ...legacy } = desired;
    const fixture = engineFor(desired, [{ service, without: LANDO_DATA_ROOT_LABEL }]);
    const { operations, remember } = previewProvider(fixture, desired, backend);
    await Effect.runPromise(remember(legacy));
    await Effect.runPromise(operations.adoptDataRoot(desired, () => Effect.succeed(undefined)));
    await Effect.runPromise(remember(desired));
    if (placement === "foreign marker")
      fixture.engine.assets.storageIdentity = storageMarker(replacementStorageUuid);
    if (placement === "missing marker") fixture.engine.assets.storageIdentity = undefined;
    const requests = fixture.engine.httpRequests.length;

    const answer = await Effect.runPromise(
      Effect.result(operations.previewApply(desired, { reconcile: false })),
    );

    const observed = fixture.engine.httpRequests.slice(requests);
    if (placement === "matching marker") {
      const applied = await Effect.runPromise(operations.apply(desired, { reconcile: false }));
      expect(applied.services?.web).toEqual({ action: "replaced", reason: "data-root" });
    }
    expect(observed.every(({ method }) => method === "GET")).toBe(true);
    if (placement === "foreign marker" || placement === "missing marker") {
      expect(answer).toMatchObject({ _tag: "Failure", failure: { operation: "storage-identity" } });
    } else {
      expect(answer).toMatchObject({
        _tag: "Success",
        success: { web: { change: { action: "replace", reason: "data-root" } } },
      });
    }
    expect(observed.filter(({ path }) => path === `/volumes/${storageMarkerName}`)).toHaveLength(
      backend === "podman" ? 1 : 0,
    );
  },
);

test("fresh Podman provider preview predicts creation without initializing storage", async () => {
  const desired = appWith([planned], true);
  const fixture = engineFor(desired, []);
  fixture.engine.assets.storageIdentity = undefined;
  const { operations } = previewProvider(fixture, desired, "podman");

  const answer = await Effect.runPromise(operations.previewApply(desired, { reconcile: false }));

  expect(answer.web?.change.action).toBe("create");
  expect(fixture.engine.httpRequests.every(({ method }) => method === "GET")).toBe(true);
  expect(fixture.engine.httpRequests.some(({ path }) => path === `/volumes/${storageMarkerName}`)).toBe(
    false,
  );
});

const dataRootReceipt = (plan: AppPlan, engine: FakeEngine) => ({
  kind: "container" as const,
  nativeName: serviceContainerName(plan, web),
  nativeId: engine.containers.get(serviceContainerName(plan, web))?.id ?? "",
  dataRoot: "/data/local",
  providerId: provider,
  appRoot: plan.root,
  appId: plan.id,
});

describe("a preview answers what the apply then does", () => {
  test.each<{
    readonly label: string;
    readonly service: ServicePlan;
    readonly seeds: ReadonlyArray<Seed>;
    readonly afterStop?: true;
    readonly reconcile?: true;
    readonly expected: unknown;
  }>([
    { label: "no container", service: planned, seeds: [], expected: { action: "created" } },
    {
      label: "a running, unchanged container",
      service: planned,
      seeds: [{ service: planned }],
      expected: { action: "kept" },
    },
    {
      label: "a restart that changes nothing",
      service: planned,
      seeds: [{ service: planned }],
      afterStop: true,
      expected: { action: "started" },
    },
    {
      label: "a restart after a setting changed",
      service: service({ command: ["serve", "--new"] }),
      seeds: [{ service: planned }],
      afterStop: true,
      expected: { action: "replaced", reason: "config" },
    },
    {
      label: "a crashed container",
      service: withToken,
      seeds: [{ service: withToken, status: "exited", exitCode: 1, held: "current" }],
      expected: { action: "started" },
    },
    {
      label: "a restart with a rotated secret file",
      service: withToken,
      seeds: [{ service: withToken, held: "earlier" }],
      afterStop: true,
      expected: { action: "replaced", reason: "secret-file" },
    },
    {
      label: "a running container that holds an earlier secret file",
      service: withToken,
      seeds: [{ service: withToken, held: "earlier" }],
      expected: { action: "kept" },
    },
    {
      label: "a container a failed start left without a record of its configuration",
      service: planned,
      seeds: [{ service: planned, status: "created", without: CREATE_CONFIG_LABEL }],
      expected: { action: "replaced", reason: "config" },
    },
    {
      label: "a rebuild",
      service: planned,
      seeds: [{ service: planned }],
      reconcile: true,
      expected: { action: "replaced", reason: "reconcile" },
    },
  ])("$label", async ({ service: desired, seeds, afterStop, reconcile, expected }) => {
    const plan = appWith([desired]);
    const fixture = engineFor(plan, seeds);
    const answer = await preview(plan, fixture, {
      ...(afterStop === undefined ? {} : { afterStop }),
      ...(reconcile === undefined ? {} : { reconcile }),
      resolveSecretFiles: () => Effect.succeed(content("current")),
    });
    expect(actionOf(answer.web?.change)).toEqual(expected);
    expect(fixture.engine.httpRequests.every(({ method }) => method === "GET")).toBe(true);

    if (afterStop === true)
      for (const container of fixture.engine.containers.entries.values()) container.status = "exited";
    const result = await Effect.runPromise(
      bringUp(plan, {
        api: fixture.api,
        ctx,
        platform: "linux",
        probeBind: () => Effect.succeed({ kind: "success" }),
        resolveSecretFiles: () => Effect.succeed(content("current")),
        ...(reconcile === undefined ? {} : { reconcile }),
      }),
    );
    expect<unknown>(result.services?.web).toEqual(expected);
  });

  test("a container from before data-root labels names that as the reason", async () => {
    const plan = appWith([planned], true);
    const fixture = engineFor(plan, [{ service: planned, without: LANDO_DATA_ROOT_LABEL }]);
    const adoptionReceipts = [dataRootReceipt(plan, fixture.engine)];
    const expected = { action: "replaced", reason: "data-root" };
    const answer = await Effect.runPromise(
      previewBringUp(plan, { ...fixtureHelperOptions, api: fixture.api, ctx, adoptionReceipts }, {}),
    );
    expect(actionOf(answer.web?.change)).toEqual(expected);
    const result = await Effect.runPromise(
      bringUp(plan, {
        api: fixture.api,
        ctx,
        adoptionReceipts,
        platform: "linux",
        probeBind: () => Effect.succeed({ kind: "success" }),
      }),
    );
    expect<unknown>(result.services?.web).toEqual(expected);
  });
});

describe("a one-shot job", () => {
  const plan = appWith([planned, prepareJob]);
  const finished: Seed = { service: prepareJob, status: "exited", exitCode: 0 };

  test("is left alone while its service keeps its container", async () => {
    const answer = await preview(plan, engineFor(plan, [{ service: planned }, finished]));
    expect(answer[job]).toEqual({ change: { action: "keep" }, idle: true });
  });

  test("runs again when its service gets a new container", async () => {
    const earlier = service({ command: ["earlier"] });
    const answer = await preview(plan, engineFor(plan, [{ service: earlier }, finished]), {
      afterStop: true,
    });
    expect(answer[job]).toEqual({ change: { action: "start" } });
  });

  test("without a container asks for no environment while its service keeps running", async () => {
    const install = service({
      name: ServiceName.make("web-install"),
      extensions: { [DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]: { kind: "npm", consumers: [web] } },
    });
    const running = appWith([planned, install]);
    const { api } = engineFor(running, [{ service: planned }]);
    const asked: string[] = [];
    const result = await Effect.runPromise(
      bringUp(running, {
        api,
        ctx,
        platform: "linux",
        resolveServiceEnvironment: ({ name }) =>
          Effect.sync(() => {
            asked.push(name);
            return {};
          }),
      }),
    );
    expect(asked).toEqual([]);
    expect(result.changed).toBe(false);
  });

  test("that needs a new container names what would make it run", async () => {
    const earlier = service({ command: ["earlier"] });
    const environmentJob = service({
      name: ServiceName.make("deps"),
      extensions: {
        [DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]: { kind: "node", consumers: [web] },
      },
    });
    const app = appWith([planned, environmentJob]);
    const answer = await preview(app, engineFor(app, [{ service: earlier }]), {
      open: { web: ["image-build"] },
    });
    expect(answer.deps).toEqual({
      change: { action: "create" },
      idle: true,
      idleUnless: ["image-build", "other-settings"],
    });
  });

  test("is undecided while its service is", async () => {
    const earlier = service({ command: ["earlier"] });
    const answer = await preview(plan, engineFor(plan, [{ service: earlier }, finished]), {
      open: { web: ["image-build"] },
    });
    expect(answer[job]).toEqual({
      change: { action: "undecided", otherwise: "keep", open: ["image-build", "other-settings"] },
      idle: true,
    });
  });
});

describe("an unsettled fact", () => {
  const changed = service({ command: ["serve", "--new"] });

  test.each<ServiceChangeFact>(["image-build", "route-urls"])(
    "%s keeps a changed configuration from being proof",
    async (fact) => {
      const plan = appWith([changed]);
      const answer = await preview(plan, engineFor(plan, [{ service: planned }]), {
        open: { web: [fact] },
      });
      expect(answer.web?.change).toEqual({
        action: "undecided",
        otherwise: "keep",
        open: [fact, "other-settings"],
      });
    },
  );

  test("host-proxy does not hide a changed configuration", async () => {
    const plan = appWith([changed]);
    const answer = await preview(plan, engineFor(plan, [{ service: planned }]), {
      open: { web: ["host-proxy"] },
      afterStop: true,
    });
    expect(answer.web?.change).toEqual({ action: "replace", reason: "config" });
  });

  test("host-proxy leaves a container that carries a contract undecided", async () => {
    const overlaid = service({
      extensions: { [HOST_PROXY_TRANSPORT_EXTENSION_KEY]: { contractDigest: "0123456789abcdef" } },
    });
    const plan = appWith([planned]);
    const answer = await preview(plan, engineFor(plan, [{ service: overlaid }]), {
      open: { web: ["host-proxy"] },
      afterStop: true,
    });
    expect(answer.web?.change).toEqual({ action: "undecided", otherwise: "start", open: ["host-proxy"] });
  });

  test("an image Lando has to build under another name proves the replacement", async () => {
    const built = (ref: string) => service({ artifact: { kind: "ref", ref, origin: "build" } });
    const plan = appWith([built("lando-build-store-podman-web-new")]);
    const seeded = built("lando-build-store-podman-web-old");
    const open = { web: ["image-build"] as const };
    const other = engineFor(plan, [{ service: seeded, image: "localhost/lando-build-store-podman-web-old" }]);
    expect((await preview(plan, other, { open })).web?.change).toEqual({
      action: "replace",
      reason: "config",
    });
    const same = engineFor(plan, [
      { service: seeded, image: "localhost/lando-build-store-podman-web-new:latest" },
    ]);
    expect((await preview(plan, same, { open })).web?.change.action).toBe("undecided");
  });

  test("preview stops on a refused secret file before inspecting its contents", async () => {
    const plan = appWith([withToken]);
    const { api } = engineFor(plan, [{ service: withToken, held: "earlier" }]);
    const denied = new ExecutionPolicyError({ message: "Denied.", remediation: "Check policy." });
    const result = await Effect.runPromise(
      Effect.flip(
        previewBringUp(
          plan,
          { ...fixtureHelperOptions, api, ctx, reconcile: false },
          {
            afterStop: true,
            resolveSecretFiles: () => Effect.fail(denied),
          },
        ),
      ),
    );
    expect(result).toBe(denied);
  });

  test("a secret file no one can read is named", async () => {
    const plan = appWith([withToken]);
    const answer = await preview(plan, engineFor(plan, [{ service: withToken, held: "earlier" }]), {
      afterStop: true,
      resolveSecretFiles: () => Effect.succeed(undefined),
    });
    expect(answer.web?.change).toEqual({ action: "undecided", otherwise: "start", open: ["secret-files"] });
  });

  test("a mounted private file that is gone is named", async () => {
    const plan = appWith([
      service({
        mounts: [
          {
            type: "bind",
            source: "/nonexistent/preview-file",
            target: PortablePath.make("/etc/private"),
            readOnly: true,
            realization: "passthrough",
            fileMode: 0o600,
          },
        ],
      }),
    ]);
    const answer = await preview(plan, engineFor(plan, [{ service: planned }]));
    expect(answer.web?.change).toEqual({
      action: "undecided",
      otherwise: "keep",
      open: ["private-file-copies"],
    });
  });
});

test("a secret reference is judged by its source, and is never asked for", async () => {
  const referenced = service({
    environment: { TOKEN: { _tag: "SecretRef", reference: SecretReference.make("TOKEN") } },
  });
  const plan = appWith([referenced]);
  const answer = await preview(plan, engineFor(plan, [{ service: referenced }]), { afterStop: true });
  expect(answer.web?.change).toEqual({ action: "start" });
});

describe("another setting that changed while the image is not known yet", () => {
  const seeded = service(settingVariables({ API_URL: "hunter2-old" }));
  const desired = service(settingVariables({ API_URL: "hunter2-new" }));
  const plan = appWith([desired]);
  const judge = (applied: AppPlan | undefined) =>
    preview(
      plan,
      engineFor(plan, [{ service: seeded }]),
      { open: { web: ["image-build"] } },
      applied === undefined ? {} : { applied },
    );

  test("settles a replacement when the record describes the container", async () => {
    expect((await judge(appWith([seeded]))).web).toEqual({
      change: { action: "replace", reason: "config" },
      changedSettings: ["environment.API_URL"],
    });
  });

  test.each([
    ["no record", undefined],
    ["a record of another container", appWith([service({ command: ["older"] })])],
  ] as const)("stays open with %s", async (_label, applied) => {
    expect((await judge(applied)).web).toEqual({
      change: { action: "undecided", otherwise: "keep", open: ["image-build", "other-settings"] },
    });
  });
});

describe("a difference that no setting names", () => {
  const leaf = (sourceIdentity: string) =>
    service({
      mounts: [
        {
          type: "bind",
          origin: "service",
          source: "/certs/web.crt",
          target: PortablePath.make("/etc/lando/certs/leaf/web.crt"),
          readOnly: true,
          realization: "passthrough",
          sourceIdentity,
        },
      ],
    });
  const judge = async (before: ServicePlan, after: ServicePlan, fact: ServiceChangeFact) => {
    const plan = appWith([after]);
    const answer = await preview(
      plan,
      engineFor(plan, [{ service: before }]),
      { open: { web: [fact] } },
      { applied: appWith([before]) },
    );
    return answer.web;
  };

  test.each<ServiceChangeFact>(["image-build", "route-urls"])(
    "such as a new certificate settles a replacement while %s is open",
    async (fact) => {
      expect(await judge(leaf("issued"), leaf("not-issued"), fact)).toEqual({
        change: { action: "replace", reason: "config" },
      });
      expect(await judge(leaf("issued"), leaf("issued"), fact)).toEqual({
        change: { action: "undecided", otherwise: "keep", open: [fact] },
      });
    },
  );

  test("is not claimed for what the open fact itself can change", async () => {
    const image = (ref: string) => service({ artifact: { kind: "ref", ref } });
    expect((await judge(image("old"), image("new"), "image-build"))?.change.action).toBe("undecided");
  });
});

describe("parking or unparking a service while another fact is open", () => {
  const normal = service(settingVariables({ API_URL: "old" }));
  const parked: ServicePlan = { ...normal, parked: true };
  const changed = settingVariables({ API_URL: "new" });

  test.each<readonly [string, ServicePlan, ServicePlan, Exclude<ServiceChange, { action: "keep" }>]>([
    ["parking", normal, parked, { action: "replace", reason: "park" }],
    ["unparking", parked, normal, { action: "replace", reason: "unpark" }],
    [
      "unparking with another change",
      parked,
      { ...normal, ...changed },
      { action: "replace", reason: "config" },
    ],
  ])("%s gives the reason it has without one", async (_label, seeded, desired, expected) => {
    const plan = appWith([desired]);
    for (const open of [undefined, ...(["image-build", "route-urls"] as const)]) {
      const answer = await preview(
        plan,
        engineFor(plan, [{ service: seeded }]),
        { afterStop: true, ...(open === undefined ? {} : { open: { web: [open] } }) },
        { applied: appWith([seeded]) },
      );
      expect([open, answer.web?.change]).toEqual([open, expected]);
      if (expected.action === "replace" && expected.reason !== "config")
        expect(answer.web?.changedSettings).toBeUndefined();
    }
  });
});

describe("a service that reads public URLs, which only the start settles", () => {
  const url = "https://web.lndo.site:8443";
  /** What the plan and the record keep; the container was created with the text. */
  const reading = (environment: ServicePlan["environment"], overrides: Partial<ServicePlan> = {}) =>
    service({ ...settingVariables(environment), ...overrides });
  const siteUrl = (...parts: RouteText["parts"]): RouteText => ({ _tag: "RouteText", parts });
  const webUrl = { service: "web", encoding: "raw" } as const;
  const recorded = reading({ SITE_URL: siteUrl(webUrl, "/app"), MODE: "old" });
  const seeded = reading({ SITE_URL: `${url}/app`, MODE: "old" });
  const record = appWith([
    {
      ...recorded,
      extensions: { ...recorded.extensions, "@lando/engine/realized-route-urls": { web: url } },
    },
  ]);
  const judge = async (desired: ServicePlan, applied: AppPlan | undefined = record) => {
    const plan = appWith([desired]);
    const answer = await preview(
      plan,
      engineFor(plan, [{ service: seeded }]),
      { open: { web: ["route-urls"] } },
      applied === undefined ? {} : { applied },
    );
    return answer.web;
  };
  const keptUnless = (...open: readonly [ServiceChangeFact, ...ServiceChangeFact[]]) => ({
    change: { action: "undecided" as const, otherwise: "keep" as const, open },
  });
  const replaced = (...changedSettings: ReadonlyArray<string>) => ({
    change: { action: "replace" as const, reason: "config" as const },
    changedSettings,
  });

  test("keeps its container unless the URLs change", async () => {
    expect(await judge(recorded)).toEqual(keptUnless("route-urls"));
  });

  test.each<readonly [string, ServicePlan, ReturnType<typeof replaced>]>([
    [
      "another variable",
      reading({ SITE_URL: siteUrl(webUrl, "/app"), MODE: "new" }),
      replaced("environment.MODE"),
    ],
    [
      "another setting",
      reading({ SITE_URL: siteUrl(webUrl, "/app"), MODE: "old" }, { command: ["serve", "--new"] }),
      replaced("command"),
    ],
    [
      "the set of variables",
      reading({ SITE_URL: siteUrl(webUrl, "/app"), MODE: "old", API_URL: siteUrl(webUrl, "/api") }),
      replaced("environment.API_URL"),
    ],
  ])("is replaced when %s changed", async (_label, desired, expected) => {
    expect(await judge(desired)).toEqual(expected);
  });

  test("keeps its container when another expression gives the same text", async () => {
    const origin = { ...webUrl, member: "origin" } as const;
    expect(await judge(reading({ SITE_URL: siteUrl(origin, "/app"), MODE: "old" }))).toEqual(
      keptUnless("route-urls"),
    );
  });

  test("claims nothing when the text around the URL changed, because the route can change with it", async () => {
    expect(await judge(reading({ SITE_URL: siteUrl(webUrl), MODE: "old" }))).toEqual(
      keptUnless("route-urls", "other-settings"),
    );
  });

  test("is not said to be only parked when the text around the URL changed too", async () => {
    const parked = (path: string) =>
      reading({ SITE_URL: siteUrl(webUrl, path), MODE: "old" }, { parked: true });
    expect((await judge(parked("/app")))?.change).toEqual({ action: "replace", reason: "park" });
    expect((await judge(parked("/other")))?.change).toEqual({ action: "replace", reason: "config" });
  });

  test("claims nothing about a URL that it was not started with", async () => {
    const apiUrl = { ...webUrl, service: "api" };
    expect(await judge(reading({ SITE_URL: siteUrl(apiUrl, "/app"), MODE: "old" }))).toEqual(
      keptUnless("route-urls", "other-settings"),
    );
    expect(await judge(recorded, appWith([recorded]))).toEqual(keptUnless("route-urls", "other-settings"));
  });
});

describe("a container from before its service got an SSH agent, while no agent is known to run", () => {
  const overlaid = (overrides: Partial<ServicePlan> = {}) =>
    service({
      environment: { SSH_AUTH_SOCK: `${AGENT_SOCKET_CONTAINER_DIR.ssh}/${SSH_AGENT_SOCKET_NAME}` },
      mounts: [
        {
          type: "bind",
          origin: "integration",
          source: "/keys/known_hosts",
          target: PortablePath.make("/etc/ssh/ssh_known_hosts"),
          readOnly: true,
          realization: "passthrough",
        },
      ],
      ...overrides,
    });
  const judge = async (desired: ServicePlan, record: { readonly applied?: AppPlan }) => {
    const plan = appWith([desired]);
    const answer = await preview(
      plan,
      engineFor(plan, [{ service: planned }]),
      { open: { web: ["agent-forwarding"] } },
      record,
    );
    return answer.web;
  };
  const applied = appWith([planned]);

  test("stays unless the agent changes that", async () => {
    expect(await judge(overlaid(), { applied })).toEqual({
      change: { action: "undecided", otherwise: "keep", open: ["agent-forwarding"] },
    });
  });

  test("is replaced when another setting changed too", async () => {
    expect(await judge(overlaid({ command: ["serve", "--new"] }), { applied })).toEqual({
      change: { action: "replace", reason: "config" },
      changedSettings: ["command"],
    });
  });

  test("is not said to match without a record of it", async () => {
    expect(await judge(overlaid({ command: ["serve", "--new"] }), {})).toEqual({
      change: { action: "undecided", otherwise: "keep", open: ["agent-forwarding", "other-settings"] },
    });
  });
});

describe("the settings that changed since the last start", () => {
  const changesOf = async (before: Partial<ServicePlan>, after: Partial<ServicePlan>) => {
    const [seeded, desired] = [service(before), service(after)];
    const plan = appWith([desired]);
    const answer = await preview(
      plan,
      engineFor(plan, [{ service: seeded }]),
      { afterStop: true },
      { applied: appWith([seeded]) },
    );
    expect(answer.web?.change).toEqual({ action: "replace", reason: "config" });
    expect(JSON.stringify(answer)).not.toContain("hunter2");
    return answer.web?.changedSettings;
  };

  test("are named without their values", async () => {
    expect(
      await changesOf(
        settingVariables({ KEPT: "same", API_URL: "old", GONE: "hunter2" }),
        settingVariables({ KEPT: "same", API_URL: "hunter2", ADDED: "hunter2" }),
      ),
    ).toEqual(["environment.API_URL", "environment.GONE", "environment.ADDED"]);
    expect(await changesOf({}, { command: ["serve", "hunter2"] })).toEqual(["command"]);
    expect(await changesOf({}, { artifact: { kind: "ref", ref: "other" } })).toEqual(["image"]);
    expect(await changesOf({}, { user: "1000", workingDirectory: PortablePath.make("/srv") })).toEqual([
      "user",
      "working_dir",
    ]);
  });

  test("are not guessed when the record already has them", async () => {
    const plan = appWith([service({ command: ["new"] })]);
    const fixture = engineFor(plan, [{ service: planned }]);
    for (const record of [{ applied: plan }, {}])
      expect((await preview(plan, fixture, { afterStop: true }, record)).web).toEqual({
        change: { action: "replace", reason: "config" },
      });
  });
});

describe("a host port Lando chose earlier", () => {
  const published = service({
    endpoints: [
      {
        port: PortNumber.make(80),
        protocol: "tcp",
        kind: "published",
        publication: { bindAddress: "127.0.0.1" },
      },
    ],
  });
  const plan = appWith([published]);
  const answerWith = async (
    status: NonNullable<Seed["status"]>,
    bound: "success" | "EADDRINUSE",
    afterStop = false,
  ) => {
    const fixture = engineFor(plan, [{ service: published, status, exitCode: 0 }]);
    const { request } = fixture.api;
    Object.assign(fixture.api, {
      request: (input: Parameters<NonNullable<typeof request>>[0]) =>
        (request?.(input) ?? Effect.die("no request")).pipe(
          Effect.map((response) =>
            /^\/containers\/[^/]+\/json$/u.test(input.path) && response.status === 200
              ? {
                  ...response,
                  body: JSON.stringify({
                    ...JSON.parse(response.body),
                    HostConfig: { PortBindings: { "80/tcp": [{ HostIp: "127.0.0.1", HostPort: "30123" }] } },
                  }),
                }
              : response,
          ),
        ),
    });
    const probed: number[] = [];
    const answer = await preview(
      plan,
      fixture,
      { afterStop },
      {
        platform: "linux",
        probeBind: (_host, port) => {
          probed.push(port);
          return Effect.succeed(bound === "success" ? { kind: bound } : { kind: bound, code: bound });
        },
      },
    );
    return { change: answer.web?.change, probed };
  };

  test("keeps a start open when something else took it", async () => {
    expect(await answerWith("exited", "EADDRINUSE")).toEqual({
      change: { action: "undecided", otherwise: "start", open: ["host-port"] },
      probed: [30123],
    });
    expect((await answerWith("exited", "success")).change).toEqual({ action: "start" });
  });

  test("is not probed while the service itself still holds it", async () => {
    expect(await answerWith("running", "EADDRINUSE", true)).toEqual({
      change: { action: "start" },
      probed: [],
    });
  });
});
