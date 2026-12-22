import { describe, expect, test } from "bun:test";
import { LandofileParseError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlan,
  type EngineIdentity,
  ServiceName,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { LandofileService } from "@lando/sdk/services";
import { Cause, Effect, Layer, Option } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { infoApp } from "../../src/operations/info.ts";
import { applied, container, leftoverHarness, strangers } from "./leftover-support.ts";

const crash = {
  imageIdentity: "sha256:worker-image",
  restartCount: 3,
  lastStartedAt: new Date("2026-12-21T10:00:00.000Z"),
  stop: { signal: "SIGTERM", gracePeriodSeconds: 10 },
};
const crashed = container("worker", crash);

const workerInfo = async (observed: ReturnType<typeof container>) => {
  const harness = leftoverHarness([], {
    inspect: ({ service }) =>
      Effect.succeed(service === observed.service ? observed : container(service, { status: "running" })),
  });
  const { services } = await Effect.runPromise(
    withResolvedCwd(applied.root, infoApp()).pipe(Effect.provide(harness.layer)),
  );
  return services.find(({ service }) => service === "worker");
};

test.each([
  { status: "exited", reported: "stopped" },
  { status: "running", reported: "running" },
] as const)(
  "info reports a $status container the last start never recorded as $reported",
  async ({ status, reported }) => {
    const worker = await workerInfo(container("worker", { status }));

    expect(worker).toMatchObject({ status: reported, connections: [], routes: [] });
    expect(worker).not.toHaveProperty("url");
  },
);

test.each([
  { whose: "another app root", stranger: { appRoot: AbsolutePath.make(`${applied.root}-other`) } },
  { whose: "another Lando data root", stranger: { dataRoot: "/lando-data/theirs" } },
])("info does not report the state of a stopped container from $whose", async ({ stranger }) => {
  const worker = await workerInfo(container("worker", { ...crash, ...stranger }));

  expect(worker).toMatchObject({ status: "unknown" });
  for (const field of ["stop", "restartCount", "startedAt"]) expect(worker).not.toHaveProperty(field);
});

test("info shows what the unrecorded container of a declared service reports about its run", async () => {
  expect(await workerInfo(crashed)).toMatchObject({
    status: "stopped",
    stop: { signal: "SIGTERM", gracePeriodSeconds: 10 },
    restartCount: 3,
    startedAt: "2026-12-21T10:00:00.000Z",
  });
});

const brokenLandofile = () => {
  const broken = Effect.fail(
    new LandofileParseError({
      message: "broken",
      filePath: `${applied.root}/.lando.yml`,
      line: 1,
      column: 1,
      layer: "canonical",
      remediation: "Fix it.",
    }),
  );
  return Layer.succeed(LandofileService, {
    discover: broken,
    discoverAt: () => broken,
  } as unknown as LandofileService["Service"]);
};

const readInfo = async (
  options: {
    readonly services?: ReadonlyArray<string>;
    readonly broken?: boolean;
    readonly createConfig?: boolean;
    readonly landofile?: AppPlan;
  },
  observed = [container("web", { status: "running" }), crashed, ...strangers],
) => {
  const harness = leftoverHarness(observed, {
    plannedApp: options.landofile ?? applied,
    inspect: ({ service }) => Effect.succeed(container(service, { status: "running" })),
  });
  const exit = await Effect.runPromiseExit(
    withResolvedCwd(
      applied.root,
      infoApp({
        ...(options.services === undefined
          ? {}
          : { services: options.services.map((name) => ServiceName.make(name)) }),
        ...(options.createConfig === undefined ? {} : { createConfig: options.createConfig }),
      }),
    ).pipe(
      Effect.provide(options.broken === true ? Layer.merge(harness.layer, brokenLandofile()) : harness.layer),
    ),
  );
  return {
    listed: harness.listed,
    services: exit._tag === "Success" ? exit.value.services : [],
    error: exit._tag === "Failure" ? Option.getOrThrow(Cause.findErrorOption(exit.cause)) : undefined,
  };
};

describe("info for a leftover the Landofile does not define", () => {
  const proven = {
    service: "worker",
    type: "unknown",
    primary: false,
    status: "stopped",
    artifact: { kind: "ref", ref: "sha256:worker-image" },
    restartCount: 3,
    startedAt: "2026-12-21T10:00:00.000Z",
    stop: { signal: "SIGTERM", gracePeriodSeconds: 10 },
    connections: [],
    routes: [],
  };

  test("shows what its container proves and says the Landofile no longer defines it", async () => {
    const { services } = await readInfo({});

    expect(services.map(({ service }) => service)).toEqual(["web", "worker"]);
    expect(services[1]).toMatchObject({ ...proven, removedFromLandofile: true });
    // Nothing recorded these, so the row leaves them out instead of guessing.
    for (const field of ["processUser", "readiness", "logSources", "mounts", "url", "hostnames"])
      expect(services[1]).not.toHaveProperty(field);
  });

  test("shows it when the Landofile does not load, without claiming it was removed", async () => {
    const { services } = await readInfo({ broken: true });

    expect(services.map(({ service }) => service)).toEqual(["web", "worker"]);
    expect(services[1]).toMatchObject(proven);
    expect(services[1]).not.toHaveProperty("removedFromLandofile");
  });

  test.each([{ broken: false }, { broken: true }])(
    "selects it by name (broken: $broken)",
    async ({ broken }) => {
      const { services } = await readInfo({ services: ["worker"], broken });

      expect(services).toHaveLength(1);
      expect(services[0]).toMatchObject(proven);
    },
  );

  test("offers it among the choices for an unknown name", async () => {
    const { error } = await readInfo({ services: ["nope"] });

    expect(error).toMatchObject({ _tag: "ServiceNotFoundError", remediation: "Choose one of: web, worker." });
  });

  test("reports the native health of a running one", async () => {
    const { services } = await readInfo({}, [
      container("web", { status: "running" }),
      container("worker", { status: "running", health: "unhealthy" }),
    ]);

    expect(services[1]).toMatchObject({ status: "running", health: { state: "unhealthy" } });
  });

  test("leaves out one that vanished before its inspection", async () => {
    const { services } = await readInfo({}, [
      container("web", { status: "running" }),
      container("worker", { status: "running", publications: { status: "missing" } }),
    ]);

    expect(services.map(({ service }) => service)).toEqual(["web"]);
  });

  test.each([
    { broken: false, reason: "removed-from-landofile" },
    { broken: true, reason: "landofile-unavailable" },
  ])("says why it has no create request (broken: $broken)", async ({ broken, reason }) => {
    const { services } = await readInfo({ broken, createConfig: true });

    expect(services[1]?.createConfig).toMatchObject({ status: "unavailable", reason });
  });

  test("lists containers once for the whole app and not at all when every name is known", async () => {
    expect((await readInfo({})).listed).toHaveLength(1);
    expect((await readInfo({ services: ["web"] })).listed).toEqual([]);
  });
});

test("info does not list containers on an engine that does not hold the app", async () => {
  const engine = (host: string): EngineIdentity => ({
    fingerprint: host,
    endpoint: `unix:///${host}/podman.sock`,
  });
  const record = { ...appliedPlanRecord(applied), engineIdentity: engine("first") };
  const harness = leftoverHarness([crashed], {
    record: record as unknown as AppPlan,
    plannedApp: applied,
    providerOverrides: { engineIdentity: engine("second") },
  });

  for (const services of [undefined, [ServiceName.make("worker")]]) {
    const exit = await Effect.runPromiseExit(
      withResolvedCwd(applied.root, infoApp(services === undefined ? {} : { services })).pipe(
        Effect.provide(harness.layer),
      ),
    );
    expect(exit._tag === "Failure" ? Cause.findErrorOption(exit.cause) : undefined).toMatchObject({
      value: { _tag: "AppPlacementError" },
    });
  }
  expect(harness.listed).toEqual([]);
});
