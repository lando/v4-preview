import { describe, expect, test } from "bun:test";
import { previewBringUp } from "@lando/container-runtime/podman/bring-up";
import { fixtureHelperOptions } from "@lando/container-runtime/testing/exec-supervision";
import { seededEngine } from "@lando/container-runtime/testing/seeded-engine";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlan,
  type LandofileEvents,
  SecretReference,
  type ServiceConfig,
  type ServiceDataVersion,
  type ServicePlan,
} from "@lando/sdk/schema";
import { type ArtifactPullSpec, ToolingEngine } from "@lando/sdk/services";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import * as BuildOrchestrator from "../../src/services/build-orchestrator.ts";
import { makeEnvSecretStore } from "../../src/services/secret-store.ts";
import { approvedProjectsLayer } from "../approved-secrets.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import {
  databaseRuntime,
  databaseVolume,
  imageIdOf,
  unstamped,
  versionedPlan,
} from "./data-version-support.ts";
import { withAuthoredProjectEvents } from "./event-plan.ts";
import { recordingEngine } from "./event-recording-engine.ts";
import { harnessCapabilities, makeHarness, plan, web } from "./start-progress-topology-support.ts";

const editService = (base: AppPlan, edit: (service: ServicePlan) => ServicePlan): AppPlan => {
  const service = base.services[web.name];
  if (service === undefined) throw new Error("fixture requires the database service");
  return makeAppPlanFixture({
    ...base,
    services: { ...base.services, [web.name]: edit(service) },
    primaryService: base.primaryService,
  });
};

const withRef = (base: AppPlan, ref: string) =>
  editService(base, (service) => ({ ...service, artifact: { kind: "ref", ref } }));

const editSeries = (
  base: AppPlan,
  edit: (
    series: NonNullable<ServiceDataVersion["series"]>,
  ) => NonNullable<ServiceDataVersion["series"]> | undefined,
) =>
  editService(base, (service) => {
    if (service.dataVersion?.series === undefined) return service;
    const { series, ...contract } = service.dataVersion;
    const edited = edit(series);
    return { ...service, dataVersion: { ...contract, ...(edited === undefined ? {} : { series: edited }) } };
  });

/** A record from before Lando read versions from images. `image` is what its tag said, if anything. */
const oldRecord = (base: AppPlan, image?: string) =>
  editSeries(base, ({ imageVersion: _rule, imageId: _id, image: _image, ...series }) => ({
    ...series,
    ...(image === undefined ? {} : { image }),
  }));

interface Image {
  readonly id: string;
  readonly digest?: string;
  readonly env?: Readonly<Record<string, string>>;
  /** The runtime no longer has it under its name. */
  readonly removed?: true;
}

/** An app with one database, started by the real build phase, so every pull is counted. */
const databaseApp = (input: {
  readonly applied: AppPlan;
  readonly ref: string;
  readonly image: Image;
  readonly upgrade?: "unsupported";
  /** The version the data records; none leaves the record missing. */
  readonly onDisk?: string;
  /** The image the running container was created from; null when the runtime does not say. */
  readonly running?: string | null;
  readonly status?: "running" | "exited";
  /** How many pulls fail before one works. */
  readonly failedPulls?: number;
  /** Lando adds a build step, so the service runs this image, built on top of the one it names. */
  readonly built?: { readonly imageId: string } | "unreadable";
  /** The service is built from a Dockerfile. */
  readonly dockerfile?: boolean;
  /** Runs once the app is down. */
  readonly onHalt?: (image: { current: Image }) => void;
  /** Event steps, which run `onStep` instead of their command. */
  readonly events?: LandofileEvents;
  readonly onStep?: (image: { current: Image }) => void;
  /** Gives the service an environment secret, read from here. */
  readonly secretEnvironment?: Readonly<Record<string, string>>;
  /** The database service as the Landofile writes it. */
  readonly authored?: ServiceConfig;
}) => {
  const edited = editService(
    withRef(unstamped(versionedPlan(plan, web, "11.4", input.upgrade)), input.ref),
    (service) => ({
      ...service,
      ...(input.dockerfile === true
        ? {
            artifact: {
              kind: "build" as const,
              context: AbsolutePath.make(makeProcessTestDir("lando-db-")),
              specInline: "FROM scratch",
            },
          }
        : {}),
      ...(input.secretEnvironment === undefined
        ? {}
        : {
            environment: {
              PASSWORD: { _tag: "SecretRef" as const, reference: SecretReference.make("DB_PASSWORD") },
            },
          }),
      ...(input.built === undefined
        ? {}
        : {
            extensions: {
              ...service.extensions,
              "@lando/core/service-features": { buildSteps: [{ phase: "image", command: "true" }] },
            },
          }),
    }),
  );
  const desired = input.events === undefined ? edited : withAuthoredProjectEvents(edited, input.events);
  const calls: string[] = [];
  const pulls: ArtifactPullSpec[] = [];
  const recorded: AppPlan[] = [];
  const warnings: string[] = [];
  const advice: (string | undefined)[] = [];
  let failures = input.failedPulls ?? 0;
  const image = { current: input.image };
  const sourceImage = (ref: string) => ({
    ref,
    providerId: plan.provider,
    ...(image.current.digest === undefined ? {} : { digest: image.current.digest }),
    imageId: image.current.id,
    env: image.current.env ?? {},
  });
  /** A build on another image gives another image. */
  const builtId = ({ imageId }: { readonly imageId: string }) =>
    image.current.id === input.image.id ? imageId : imageIdOf(`99${image.current.id.slice(-64, -56)}`);
  const { layer } = makeHarness({
    plannedApp: desired,
    appliedPlans: [input.applied],
    ...(input.secretEnvironment === undefined
      ? {}
      : { secretStore: makeEnvSecretStore({ env: input.secretEnvironment }) }),
    inspect: (target) =>
      Effect.sync(() => {
        if (target.plan !== undefined) calls.push("inspect");
        const { imageIdentity, ...observed } = databaseRuntime(input.applied, target.service);
        const status = calls.includes("apply") ? "running" : (input.status ?? observed.status);
        const runtime = { ...observed, status };
        return input.running === null
          ? runtime
          : { ...runtime, imageIdentity: input.running ?? imageIdentity };
      }),
    exec: () =>
      Effect.sync(() => {
        calls.push("exec");
        return {
          exitCode: 0,
          stdout: input.onDisk === undefined ? "-\0" : `+${input.onDisk}.3-MariaDB\n\0`,
          stderr: "",
        };
      }),
    providerOverrides: {
      capabilities: { ...harnessCapabilities, artifactPull: true },
      pullArtifact: (spec) =>
        Effect.suspend(() => {
          pulls.push(spec);
          const unavailable = Effect.fail(
            new ProviderUnavailableError({
              providerId: plan.provider,
              operation: "pullArtifact",
              message: "Registry unreachable.",
              remediation: "Retry.",
            }),
          );
          if (input.built !== undefined && spec.ref !== input.ref)
            return input.built === "unreadable"
              ? unavailable
              : Effect.succeed({
                  ref: spec.ref,
                  providerId: plan.provider,
                  imageId: builtId(input.built),
                  env: image.current.env ?? {},
                });
          if (image.current.removed === true && spec.policy === "never") return unavailable;
          if (failures > 0) {
            failures -= 1;
            return unavailable;
          }
          return Effect.succeed(sourceImage(spec.ref));
        }),
      findArtifact: ({ ref }) =>
        Effect.succeed(
          ref === input.ref && image.current.removed === true
            ? undefined
            : {
                ...sourceImage(ref),
                ...(ref !== input.ref && typeof input.built === "object"
                  ? { imageId: builtId(input.built) }
                  : {}),
              },
        ),
      previewApply: (previewed, { reconcile: _reconcile, ...rest }) =>
        previewBringUp(
          previewed,
          {
            ...fixtureHelperOptions,
            api: seededEngine(
              previewed,
              Object.values(previewed.services).map((service) => ({
                service,
                imageId: typeof input.built === "object" ? input.built.imageId : input.image.id,
              })),
            ).api,
            ctx: { providerId: plan.provider, remediation: "Retry.", env: {} },
          },
          rest,
        ),
      buildArtifact: ({ ref }) => Effect.succeed({ ref: ref ?? "", providerId: plan.provider }),
      observeBoundVolume: () => Effect.succeed(databaseVolume(input.applied)),
    },
    onPublish: (event) =>
      Effect.sync(() => {
        if (event._tag === "message.warn" && event.code === "LANDO_DATABASE_VERSION_UNVERIFIED") {
          warnings.push(event.body);
          advice.push(event.remediation);
        }
      }),
    apply: (applied, options) =>
      Effect.sync(() => {
        calls.push("apply");
        recorded.push((options.recordedPlan ?? applied) as AppPlan);
        return { changed: true };
      }),
    onStop: () => {
      calls.push("stop");
    },
    onDestroy: () => {
      calls.push("stop");
      input.onHalt?.(image);
    },
  });
  return {
    calls,
    pulls,
    warnings,
    advice,
    layer: Layer.merge(
      BuildOrchestrator.layer,
      Layer.succeed(
        ToolingEngine,
        recordingEngine([], undefined, () => input.onStep?.(image)),
      ),
    ).pipe(Layer.provideMerge(layer)),
    target: {
      app: { kind: "user" as const, id: desired.id, root: desired.root },
      root: desired.root,
      plan: desired,
      ...(input.authored === undefined && input.events === undefined
        ? {}
        : {
            landofile: literalTestLandofile(
              {
                name: desired.name,
                ...(input.authored === undefined ? {} : { services: { [web.name]: input.authored } }),
              },
              desired.root,
            ),
          }),
    },
    recordedSeries: () => recorded.at(-1)?.services[web.name]?.dataVersion?.series,
  };
};

const start = (app: ReturnType<typeof databaseApp>) =>
  startApp({ noSnapshot: true }, app.target).pipe(
    Effect.provide(approvedProjectsLayer),
    Effect.provide(app.layer),
  );

const applied = versionedPlan(plan, web, "11.4");
const mariadb = (version: string): Image => ({
  id: imageIdOf(version),
  env: { MARIADB_VERSION: `1:${version}.2+maria~ubu2404` },
});

describe("reading a database's version from its image", () => {
  test.each(["mariadb:11.4", "mariadb:latest", `mirror.test/db@sha256:${"a".repeat(64)}`])(
    "an unchanged %s start pulls once and looks at nothing else",
    async (ref) => {
      const app = databaseApp({ applied: withRef(applied, ref), ref, image: mariadb("11.4") });
      const result = await Effect.runPromise(start(app));

      expect(app.pulls).toEqual([{ ref, policy: "missing", readEnv: ["MARIADB_VERSION"] }]);
      expect(app.calls).toEqual(["apply"]);
      expect(app.warnings).toEqual([]);
      expect(result.dataVersionChanges).toBeUndefined();
    },
  );

  test("a newer latest upgrades existing data and records what the image said", async () => {
    const app = databaseApp({ applied, ref: "mariadb:latest", image: mariadb("13.1"), onDisk: "11.4" });
    const result = await Effect.runPromise(start(app));

    expect(result.dataVersionChanges).toEqual([{ service: "web", from: "11.4", to: "13.1" }]);
    expect(app.pulls).toHaveLength(1);
    expect(app.recordedSeries()).toMatchObject({ image: "13.1", imageId: imageIdOf("13.1") });
    expect(JSON.stringify(app.recordedSeries())).not.toContain("ubu2404");
  });

  test.each([
    ["start", startApp],
    ["restart", restartApp],
    ["rebuild", rebuildApp],
  ] as const)(
    "%s refuses an unsupported change behind latest before touching anything",
    async (_name, run) => {
      const app = databaseApp({
        applied: versionedPlan(plan, web, "11.4", "unsupported"),
        ref: "mariadb:latest",
        image: mariadb("13.1"),
        onDisk: "11.4",
        upgrade: "unsupported",
      });
      const error = await Effect.runPromise(run({}, app.target).pipe(Effect.provide(app.layer), Effect.flip));

      expect(error).toMatchObject({
        _tag: "ServiceDataVersionError",
        image: "mariadb:latest",
        dataVersion: { direction: "upgrade", dataVersion: "11.4", imageVersion: "13.1" },
      });
      expect(app.calls).toEqual(["inspect", "exec"]);
    },
  );
});

describe("an image that does not state its version", () => {
  const custom = { id: imageIdOf("77") };

  test("a different image over existing data warns once and starts", async () => {
    const app = databaseApp({ applied, ref: "example/db:custom", image: custom });
    const result = await Effect.runPromise(start(app));

    expect(app.warnings).toEqual([expect.stringContaining("its image does not state a version")]);
    expect(app.calls).toEqual(["inspect", "apply"]);
    expect(result.dataVersionChanges).toBeUndefined();
  });

  test.each([
    ["type", { type: "mariadb:11.4" }],
    ["image", { type: "mariadb", image: "example/db:custom" }],
    ["build", { type: "mariadb", build: { context: "." } }],
  ] as const)("the warning names `%s` when that key selects the version", async (key, authored) => {
    const app = databaseApp({ applied, ref: "example/db:custom", image: custom, authored });
    await Effect.runPromise(start(app));

    expect(app.advice).toEqual([expect.stringContaining(`\`services.web.${key}\``)]);
  });

  test("the image already applied stays silent", async () => {
    const ref = "example/db:custom";
    const record = editSeries(withRef(applied, ref), ({ image: _image, ...series }) => ({
      ...series,
      imageId: custom.id,
    }));
    const app = databaseApp({ applied: record, ref, image: custom });
    await Effect.runPromise(start(app));

    expect(app.warnings).toEqual([]);
    expect(app.calls).toEqual(["apply"]);
  });
});

describe("an image that Lando adds build steps to", () => {
  const built = { imageId: imageIdOf("99") };
  /** The record of a start that ran the built image. */
  const record = (ref: string, image: string | undefined, imageId = built.imageId) =>
    editSeries(withRef(applied, ref), ({ image: _image, ...series }) => ({
      ...series,
      ...(image === undefined ? {} : { image }),
      imageId,
    }));

  test.each([
    ["states its version", "mariadb:11.4", mariadb("11.4"), "11.4"],
    ["states no version", "example/db:custom", { id: imageIdOf("77") }, undefined],
  ] as const)(
    "records the image the service runs when it %s, and stays silent",
    async (_name, ref, image, version) => {
      const app = databaseApp({ applied: record(ref, version), ref, image, built });
      const result = await Effect.runPromise(start(app));

      expect(app.recordedSeries()?.imageId).toBe(built.imageId);
      expect(app.warnings).toEqual([]);
      expect(result.dataVersionChanges).toBeUndefined();
      expect(app.calls).toEqual(["apply"]);
    },
  );

  test("another build of an image that states no version warns once", async () => {
    const ref = "example/db:custom";
    const image = { id: imageIdOf("77") };
    const app = databaseApp({ applied: record(ref, undefined, imageIdOf("55")), ref, image, built });
    await Effect.runPromise(start(app));

    expect(app.warnings).toEqual([expect.stringContaining("its image does not state a version")]);
  });

  test.each([
    ["runs that build already", "running", []],
    ["is stopped on it", "exited", [expect.stringContaining("its image does not state a version")]],
  ] as const)("a change its record missed, when the container %s", async (_name, status, warnings) => {
    const ref = "example/db:custom";
    const app = databaseApp({
      applied: record(ref, undefined, imageIdOf("55")),
      ref,
      image: { id: imageIdOf("77") },
      built,
      running: built.imageId,
      status,
    });
    await Effect.runPromise(start(app));

    expect(app.warnings).toEqual([...warnings]);
  });

  test("still refuses an unsupported change before it builds or touches anything", async () => {
    const app = databaseApp({
      applied: versionedPlan(plan, web, "11.4", "unsupported"),
      ref: "mariadb:latest",
      image: mariadb("13.1"),
      onDisk: "11.4",
      upgrade: "unsupported",
      built,
    });
    const error = await Effect.runPromise(start(app).pipe(Effect.flip));

    expect(error).toMatchObject({ _tag: "ServiceDataVersionError", image: "mariadb:latest" });
    expect(app.calls).toEqual(["inspect", "exec"]);
  });

  test("a start that keeps the container of a built image asks for no secret", async () => {
    const ref = "mariadb:11.4";
    const secrets: Record<string, string> = { LANDO_SECRET_DB_PASSWORD: "hunter2" };
    const app = databaseApp({
      applied: record(ref, "11.4"),
      ref,
      image: { ...mariadb("11.4"), digest: `sha256:${"d".repeat(64)}` },
      built,
      secretEnvironment: secrets,
    });
    // The first start builds the image, and the second finds it.
    await Effect.runPromise(start(app));
    Reflect.deleteProperty(secrets, "LANDO_SECRET_DB_PASSWORD");
    app.calls.length = 0;
    await Effect.runPromise(start(app));
    expect(app.calls).toContain("apply");
  });

  test("a built image that cannot be read stops the start before the data is opened", async () => {
    const app = databaseApp({
      applied,
      ref: "mariadb:11.4",
      image: mariadb("11.4"),
      built: "unreadable",
    });
    const error = await Effect.runPromise(start(app).pipe(Effect.flip));

    expect(error).toMatchObject({ _tag: "ProviderUnavailableError", operation: "pullArtifact" });
    expect(app.calls).not.toContain("apply");
  });
});

describe("a database built from a Dockerfile", () => {
  const relaunches = [
    ["restart", restartApp, undefined],
    ["restart", restartApp, [web.name]],
    ["rebuild", rebuildApp, undefined],
    ["rebuild", rebuildApp, [web.name]],
  ] as const;
  const older = { ref: "unused", dockerfile: true, onDisk: "11.4", image: mariadb("10.6") } as const;

  test.each(relaunches)("%s refuses an older version before it stops anything", async (_n, run, services) => {
    const app = databaseApp({ ...older, applied });
    const error = await Effect.runPromise(
      run(services === undefined ? {} : { services }, app.target).pipe(
        Effect.provide(app.layer),
        Effect.flip,
      ),
    );

    expect(error).toMatchObject({
      _tag: "ServiceDataVersionError",
      dataVersion: { direction: "downgrade", dataVersion: "11.4", imageVersion: "10.6" },
    });
    expect(app.calls).not.toContain("stop");
    expect(app.calls).not.toContain("apply");
  });

  test("a restart refuses an older version that the image got during the stop", async () => {
    const app = databaseApp({
      ...older,
      applied,
      image: mariadb("11.4"),
      onHalt: (image) => {
        image.current = mariadb("10.6");
      },
    });
    const error = await Effect.runPromise(
      restartApp({}, app.target).pipe(Effect.provide(app.layer), Effect.flip),
    );

    expect(error).toMatchObject({
      _tag: "ServiceDataVersionError",
      dataVersion: { direction: "downgrade", imageVersion: "10.6" },
    });
    expect(app.calls).toContain("stop");
    expect(app.calls).not.toContain("apply");
  });
});

describe.each([
  ["runs", {}],
  ["is built on", { built: { imageId: imageIdOf("99") } }],
] as const)("a local image that a database %s, when an event step changes it", (_name, options) => {
  const ref = "my-database";
  const changing = (operation: "restart" | "rebuild", event: string, to: string, from = "11.4") =>
    databaseApp({
      ...options,
      applied: withRef(applied, ref),
      ref,
      image: mariadb(from),
      onDisk: "11.4",
      events: { [event === "first" ? `pre-${operation}` : event]: ["change it"] },
      onStep: (image) => {
        image.current = mariadb(to);
      },
    });
  const cases = [
    ["restart", restartApp, undefined],
    ["rebuild", rebuildApp, undefined],
  ] as const;

  test.each(cases)("%s refuses an older version from after the stop", async (operation, run) => {
    const app = changing(operation, "post-stop", "10.6");
    const error = await Effect.runPromise(run({}, app.target).pipe(Effect.provide(app.layer), Effect.flip));

    expect(error).toMatchObject({
      _tag: "ServiceDataVersionError",
      dataVersion: { direction: "downgrade", dataVersion: "11.4", imageVersion: "10.6" },
    });
    expect(app.calls).toContain("stop");
    expect(app.calls).not.toContain("apply");
  });

  test.each(cases)("%s upgrades to a newer version from after the stop", async (operation, run) => {
    const app = changing(operation, "pre-start", "13.1");
    const result = await Effect.runPromise(
      run({ noSnapshot: true }, app.target).pipe(Effect.provide(app.layer)),
    );

    expect(result.dataVersionChanges).toEqual([{ service: "web", from: "11.4", to: "13.1" }]);
    expect(app.recordedSeries()).toMatchObject({ image: "13.1" });
    expect(app.pulls.filter((pull) => pull.ref === ref && pull.policy !== "never")).toHaveLength(1);
  });

  test.each(cases)("%s changes nothing when a step puts back the version it ran", async (operation, run) => {
    const app = changing(operation, "first", "11.4", "13.1");
    const result = await Effect.runPromise(
      run({ noSnapshot: true }, app.target).pipe(Effect.provide(app.layer)),
    );

    expect(result.dataVersionChanges).toBeUndefined();
    expect(app.recordedSeries()).toMatchObject({ image: "11.4" });
  });

  test.each(cases)("%s goes on when a step after the stop removes its name", async (_operation, run) => {
    const app = databaseApp({
      ...options,
      applied: withRef(applied, ref),
      ref,
      image: mariadb("11.4"),
      onDisk: "11.4",
      events: { "post-stop": ["remove it"] },
      onStep: (image) => {
        image.current = { ...image.current, removed: true };
      },
    });
    const result = await Effect.runPromise(run({}, app.target).pipe(Effect.provide(app.layer)));

    expect(result.dataVersionChanges).toBeUndefined();
    expect(app.calls).toContain("apply");
    expect(app.recordedSeries()).toMatchObject({ image: "11.4" });
  });

  test.each([...cases, ["restart", restartApp, [web.name]], ["rebuild", rebuildApp, [web.name]]] as const)(
    "%s refuses an older version from before the stop, with the app still running",
    async (operation, run, services) => {
      const app = changing(operation, "first", "10.6");
      const error = await Effect.runPromise(
        run(services === undefined ? {} : { services }, app.target).pipe(
          Effect.provide(app.layer),
          Effect.flip,
        ),
      );

      expect(error).toMatchObject({ _tag: "ServiceDataVersionError", dataVersion: { imageVersion: "10.6" } });
      expect(app.calls).not.toContain("stop");
      expect(app.calls).not.toContain("apply");
    },
  );
});

describe("a record from before image ids", () => {
  test("a matching tag version needs no look at the data", async () => {
    const app = databaseApp({
      applied: oldRecord(applied, "11.4"),
      ref: "mariadb:11.4",
      image: mariadb("11.4"),
    });
    await Effect.runPromise(start(app));

    expect(app.calls).toEqual(["apply"]);
    expect(app.recordedSeries()).toMatchObject({ image: "11.4", imageId: imageIdOf("11.4") });
  });

  test("a container already on the image is no upgrade", async () => {
    const app = databaseApp({
      applied: oldRecord(withRef(applied, "mariadb:latest")),
      ref: "mariadb:latest",
      image: mariadb("11.4"),
      running: imageIdOf("11.4").replace("sha256:", ""),
    });
    const result = await Effect.runPromise(start(app));

    expect(result.dataVersionChanges).toBeUndefined();
    expect(app.warnings).toEqual([]);
    expect(app.calls).toEqual(["inspect", "apply"]);
  });

  test.each(
    [
      { image: { id: imageIdOf("77") }, says: "no version" },
      { image: mariadb("11.4"), says: "a version the data does not" },
    ].flatMap(({ image, says }) => [
      { image, says, container: "an unknown image", running: null, warned: 0 },
      { image, says, container: "that image", running: image.id, warned: 0 },
      { image, says, container: "another image", running: imageIdOf("55"), warned: 1 },
    ]),
  )("an image that states $says, over a container on $container", async ({ image, running, warned }) => {
    const ref = "example/db:custom";
    const app = databaseApp({ applied: oldRecord(withRef(applied, ref)), ref, image, running });
    const result = await Effect.runPromise(start(app));

    expect(result.dataVersionChanges).toBeUndefined();
    expect(app.warnings).toHaveLength(warned);
  });

  test("a moved tag still upgrades from the version on disk", async () => {
    const app = databaseApp({
      applied: oldRecord(withRef(applied, "mariadb:latest")),
      ref: "mariadb:latest",
      image: mariadb("13.1"),
      running: imageIdOf("11.4"),
      onDisk: "11.4",
    });
    const result = await Effect.runPromise(start(app));

    expect(result.dataVersionChanges).toEqual([{ service: "web", from: "11.4", to: "13.1" }]);
  });
});

describe("an image that cannot be acquired yet", () => {
  // `restart` pulls only a missing image. `rebuild` pulls, then looks for a local copy.
  test.each([
    ["restart", restartApp],
    ["rebuild", rebuildApp],
  ] as const)("%s fails with the app still running", async (_name, run) => {
    const app = databaseApp({
      applied,
      ref: "mariadb:latest",
      image: mariadb("13.1"),
      failedPulls: Number.POSITIVE_INFINITY,
    });
    const error = await Effect.runPromise(run({}, app.target).pipe(Effect.provide(app.layer), Effect.flip));

    expect(error).toMatchObject({ _tag: "ProviderUnavailableError", operation: "pullArtifact" });
    expect(app.calls).not.toContain("stop");
    expect(app.calls).not.toContain("apply");
  });

  // A `rebuild` tries twice before it gives up, so its first two pulls must fail.
  const late = [
    ["start", startApp, 1],
    ["restart", restartApp, 1],
    ["rebuild", rebuildApp, 2],
  ] as const;

  test.each(late)("%s refuses incompatible data once it gets the image", async (_name, run, failedPulls) => {
    const app = databaseApp({
      applied: versionedPlan(plan, web, "11.4", "unsupported"),
      ref: "mariadb:latest",
      image: mariadb("13.1"),
      onDisk: "11.4",
      upgrade: "unsupported",
      failedPulls,
    });
    const error = await Effect.runPromise(run({}, app.target).pipe(Effect.provide(app.layer), Effect.flip));

    expect(error).toMatchObject({
      _tag: "ServiceDataVersionError",
      dataVersion: { direction: "upgrade", dataVersion: "11.4", imageVersion: "13.1" },
    });
    expect(app.calls).not.toContain("stop");
    expect(app.calls).not.toContain("apply");
  });

  test.each(late)(
    "%s checks the data once it gets the image, then upgrades",
    async (_name, run, failedPulls) => {
      const app = databaseApp({
        applied,
        ref: "mariadb:latest",
        image: mariadb("13.1"),
        onDisk: "11.4",
        failedPulls,
      });
      const result = await Effect.runPromise(
        run({ noSnapshot: true }, app.target).pipe(Effect.provide(app.layer)),
      );

      expect(result.dataVersionChanges).toEqual([{ service: "web", from: "11.4", to: "13.1" }]);
      expect(app.recordedSeries()).toMatchObject({ image: "13.1", imageId: imageIdOf("13.1") });
    },
  );
});
