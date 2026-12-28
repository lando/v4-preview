import { expect, test } from "bun:test";
import { ServiceExecError } from "@lando/sdk/errors";
import { AbsolutePath, type AppPlan, ServiceName } from "@lando/sdk/schema";
import { type ArtifactPullSpec, type CommandSpec, DataMover, type ExecTarget } from "@lando/sdk/services";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Context, Effect } from "effect";
import { withAppActivation, withStorageResetActivation } from "../../src/operations/app-activation.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import {
  databaseRuntime,
  databaseVolume,
  pulledDatabaseImage,
  unstamped,
  versionedPlan,
  versionedService,
} from "./data-version-support.ts";
import { harnessCapabilities, makeHarness, plan, web } from "./start-progress-topology-support.ts";

const pullsDatabaseImages = {
  capabilities: { ...harnessCapabilities, artifactPull: true },
  pullArtifact: (spec: ArtifactPullSpec) => Effect.succeed(pulledDatabaseImage(spec, plan.provider)),
};

const target = (desired: typeof plan) => ({
  app: { kind: "user" as const, id: desired.id, root: desired.root },
  root: desired.root,
  plan: desired,
});

const setup = (input: {
  readonly from: string;
  readonly to: string;
  readonly evidence: "record" | "running-image" | "stopped" | "exec-failure" | "oversized" | "no-record";
  readonly upgrade?: "in-place" | "unsupported";
  readonly proof?: "wrong-app" | "unowned-container" | "wrong-store" | "wrong-image" | "read-failed";
}) => {
  const previous = versionedPlan(plan, web, input.from);
  const desired = unstamped(versionedPlan(plan, web, input.to, input.upgrade));
  const observations: string[] = [];
  const mutations: string[] = [];
  const timeline: ({ readonly kind: "notice"; readonly body: string } | { readonly kind: "apply" })[] = [];
  const unverified: string[] = [];
  const exec = (t: ExecTarget, cmd: CommandSpec) => {
    if (
      t.expectedContainerId !== "database-original" ||
      !cmd.command.includes("/var/lib/mysql/mariadb_upgrade_info")
    )
      return Effect.die("Unpinned version read or wrong record path");
    observations.push("read");
    if (input.evidence === "exec-failure")
      return Effect.fail(
        new ServiceExecError({
          providerId: plan.provider,
          service: web.name,
          operation: "exec",
          message: "Container is gone",
          remediation: "Observe the current container.",
        }),
      );
    if (input.proof === "read-failed") return Effect.succeed({ exitCode: 1, stdout: "", stderr: "" });
    const stdout =
      input.evidence === "running-image" || input.evidence === "no-record"
        ? "-\0"
        : `+${input.from}.13-MariaDB\n${input.evidence === "oversized" ? "x".repeat(4096) : ""}\0`;
    return Effect.succeed({ exitCode: 0, stdout, stderr: "" });
  };
  const harness = makeHarness({
    plannedApp: desired,
    appliedPlans: [previous],
    inspect: (t) =>
      Effect.sync(() => {
        const runtime = databaseRuntime(previous, t.service);
        if (t.plan === undefined) return runtime;
        observations.push("inspect");
        if (input.evidence === "stopped") return { ...runtime, status: "exited", exitCode: 0 } as const;
        if (input.proof === "wrong-app") return { ...runtime, appRoot: AbsolutePath.make("/foreign") };
        if (input.proof === "unowned-container") return { ...runtime, labels: {} };
        if (input.evidence === "running-image")
          return {
            ...runtime,
            health: "healthy",
            imageIdentity: input.proof === "wrong-image" ? `sha256:${"2".repeat(64)}` : runtime.imageIdentity,
          } as const;
        return runtime;
      }),
    providerOverrides: {
      ...pullsDatabaseImages,
      observeBoundVolume: (target, destination) => {
        if (target.expectedContainerId !== "database-original" || destination !== "/var/lib/mysql")
          return Effect.die("Unbound version volume observation");
        return Effect.succeed(
          databaseVolume(previous, input.proof === "wrong-store" ? "foreign" : undefined),
        );
      },
    },
    exec,
    onPublish: (event) =>
      Effect.sync(() => {
        if (event._tag === "message.info") timeline.push({ kind: "notice", body: event.body });
        if (event._tag === "message.warn" && event.code === "LANDO_DATABASE_VERSION_UNVERIFIED")
          unverified.push(event.body);
      }),
    onApply: () => {
      mutations.push("apply");
      timeline.push({ kind: "apply" });
    },
    onStop: () => {
      mutations.push("stop");
    },
    onDestroy: () => {
      mutations.push("destroy");
    },
  });
  return { ...harness, target: target(desired), observations, mutations, timeline, unverified };
};

test("warm start adds no data version provider calls", async () => {
  const fixture = setup({ from: "11.4", to: "11.4", evidence: "record" });
  const result = await Effect.runPromise(startApp({}, fixture.target).pipe(Effect.provide(fixture.layer)));
  expect(fixture.observations).toEqual([]);
  expect(fixture.unverified).toEqual([]);
  expect(result.dataVersionChanges).toBeUndefined();
});

test.each(["start", "selected restart", "rebuild"] as const)(
  "%s refuses a downgrade before stopping or applying",
  async (operation) => {
    const fixture = setup({ from: "11.4", to: "10.11", evidence: "record" });
    const effect =
      operation === "start"
        ? startApp({}, fixture.target)
        : operation === "selected restart"
          ? restartApp({ services: [web.name] }, fixture.target)
          : rebuildApp({}, fixture.target);
    const error = await Effect.runPromise(Effect.flip(effect.pipe(Effect.provide(fixture.layer))));
    expect(error).toMatchObject({
      _tag: "ServiceDataVersionError",
      image: "mariadb:10.11",
      appliedImage: "mariadb:11.4",
      dataVersion: { direction: "downgrade", evidence: "record", dataVersion: "11.4", imageVersion: "10.11" },
      message: expect.stringContaining("the previous container is still running unchanged"),
      remediation: expect.stringMatching(
        /services\.web\.type.*mariadb:11\.4.*export taken before the upgrade.*Importing across versions is not guaranteed.*lando storage:reset -s web --path \/var\/lib\/mysql.*no snapshot.*lando db:import dump\.sql\.gz --service web --yes/su,
      ),
    });
    expect(fixture.observations).toEqual(["inspect", "read"]);
    expect(fixture.mutations).toEqual([]);
  },
);

test("a healthy running server supplies version evidence when the record is absent", async () => {
  const fixture = setup({ from: "11.4", to: "10.11", evidence: "running-image" });
  const error = await Effect.runPromise(
    Effect.flip(startApp({}, fixture.target).pipe(Effect.provide(fixture.layer))),
  );
  expect(error).toMatchObject({
    _tag: "ServiceDataVersionError",
    message: expect.stringContaining("data last opened by MariaDB 11.4"),
    dataVersion: {
      direction: "downgrade",
      evidence: "running-image",
      dataVersion: "11.4",
      imageVersion: "10.11",
    },
  });
});

test.each([
  ["wrong-app", "record", ["inspect"], "belongs to"],
  ["unowned-container", "record", ["inspect"], "belongs to"],
  ["wrong-store", "record", ["inspect"], "database volume"],
  ["wrong-image", "running-image", ["inspect", "read"], "no version record"],
  ["read-failed", "running-image", ["inspect", "read"], "could not be read"],
] as const)("warns and continues with %s evidence", async (proof, evidence, observations, reason) => {
  const fixture = setup({ from: "11.4", to: "10.11", evidence, proof });
  const result = await Effect.runPromise(startApp({}, fixture.target).pipe(Effect.provide(fixture.layer)));
  expect(result.dataVersionChanges).toBeUndefined();
  expect(fixture.mutations).toEqual(["apply"]);
  expect(fixture.observations).toEqual([...observations]);
  expect(fixture.unverified).toEqual([expect.stringContaining(reason)]);
});

test("an unsupported upgrade refuses even though the old version is lower", async () => {
  const fixture = setup({ from: "10.11", to: "11.4", evidence: "record", upgrade: "unsupported" });
  const error = await Effect.runPromise(
    Effect.flip(startApp({}, fixture.target).pipe(Effect.provide(fixture.layer))),
  );
  expect(error).toMatchObject({ _tag: "ServiceDataVersionError", dataVersion: { direction: "upgrade" } });
  expect(fixture.mutations).toEqual([]);
});

test.each(["stopped", "no-record", "exec-failure", "oversized"] as const)(
  "a %s prior server does not establish a downgrade",
  async (evidence) => {
    const fixture = setup({ from: "11.4", to: "10.11", evidence });
    const result = await Effect.runPromise(startApp({}, fixture.target).pipe(Effect.provide(fixture.layer)));
    expect(result.dataVersionChanges).toBeUndefined();
    expect(fixture.mutations).toEqual(["apply"]);
    expect(fixture.observations).toEqual(
      evidence === "stopped" ? ["inspect", "inspect"] : ["inspect", "read"],
    );
    expect(fixture.unverified).toHaveLength(1);
  },
);

test.each([
  ["stopped", "applied-plan", ["inspect", "inspect"]],
  ["no-record", "applied-plan", ["inspect", "read"]],
  ["record", "record", ["inspect", "read"]],
  ["running-image", "running-image", ["inspect", "read"]],
  ["exec-failure", "applied-plan", ["inspect", "read"]],
] as const)("admits an in-place upgrade with %s evidence", async (evidence, source, observations) => {
  const fixture = setup({ from: "10.11", to: "11.4", evidence });
  const upgrades = await Effect.runPromise(
    withAppActivation(
      {
        operation: "start",
        target: fixture.target,
        services: undefined,
        signal: undefined,
        noSnapshot: true,
        managed: undefined,
      },
      ({ dataUpgrades }) => Effect.succeed(dataUpgrades),
    ).pipe(Effect.provide(fixture.layer)),
  );
  expect(upgrades).toMatchObject([{ service: "web", from: "10.11", to: "11.4", source }]);
  expect(fixture.observations).toEqual([...observations]);
});

test("an older applied series alone does not refuse an unsupported upgrade", async () => {
  const fixture = setup({ from: "10.11", to: "11.4", evidence: "stopped", upgrade: "unsupported" });
  const result = await Effect.runPromise(startApp({}, fixture.target).pipe(Effect.provide(fixture.layer)));
  expect(result.dataVersionChanges).toBeUndefined();
  expect(fixture.mutations).toEqual(["apply"]);
});

test("reports an in-place upgrade before applying", async () => {
  const fixture = setup({ from: "10.11", to: "11.4", evidence: "record" });
  const result = await Effect.runPromise(
    startApp({}, fixture.target).pipe(
      Effect.updateContext((context: Context.Context<Effect.Services<ReturnType<typeof startApp>>>) =>
        Context.omit(DataMover)(context),
      ),
      Effect.provide(fixture.layer),
    ),
  );
  expect(result.dataVersionChanges).toEqual([{ service: "web", from: "10.11", to: "11.4" }]);
  const firstApply = fixture.timeline.findIndex(({ kind }) => kind === "apply");
  expect(fixture.timeline[firstApply]).toEqual({ kind: "apply" });
  expect(fixture.timeline.slice(0, firstApply)).toContainEqual({
    kind: "notice",
    body: expect.stringMatching(/\bweb\b.*\bMariaDB\b.*\b10\.11\b.*\b11\.4\b/su),
  });
  expect(fixture.timeline.slice(0, firstApply)).toContainEqual({
    kind: "notice",
    body: expect.stringMatching(/no restore point.*web/iu),
  });
});

const db = ServiceName.make("db");

test.each([
  [db, web.name],
  [web.name, db],
] as const)(
  "a reset of %s still checks the retained data version for %s in the start closure",
  async (discarded, retained) => {
    const pair = (image: string): AppPlan =>
      makeAppPlanFixture({
        ...plan,
        services: Object.fromEntries(
          [db, web.name].map((name) => [
            name,
            versionedService(
              {
                ...web,
                name,
                dependsOn:
                  name === discarded
                    ? [{ service: retained, condition: "service_started", required: true }]
                    : [],
              },
              { image, store: `${name}-data` },
            ),
          ]),
        ),
        stores: [
          { name: "db-data", scope: "service", kind: "data" },
          { name: "web-data", scope: "service", kind: "data" },
        ],
        primaryService: plan.primaryService,
      });
    const applied = pair("11.4");
    const desired = unstamped(pair("10.11"));
    const { layer } = makeHarness({
      plannedApp: desired,
      appliedPlans: [applied],
      inspect: ({ service }) => Effect.succeed(databaseRuntime(applied, service)),
      providerOverrides: {
        ...pullsDatabaseImages,
        observeBoundVolume: ({ service }) => Effect.succeed(databaseVolume(applied, `${service}-data`)),
      },
      exec: () => Effect.succeed({ exitCode: 0, stdout: "+11.4.13-MariaDB\n\0", stderr: "" }),
    });
    const error = await Effect.runPromise(
      withStorageResetActivation(
        {
          operation: "start",
          target: target(desired),
          services: [discarded],
          signal: undefined,
          managed: undefined,
          resetStorage: { scope: { kind: "service" } },
        },
        () => Effect.void,
      ).pipe(Effect.provide(layer), Effect.flip),
    );

    expect(error).toMatchObject({ _tag: "ServiceDataVersionError", service: retained });
  },
);
