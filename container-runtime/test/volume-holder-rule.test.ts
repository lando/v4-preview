import { expect, test } from "bun:test";
import {
  type AppPlan,
  type DataStorePlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServiceRunStatus,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import type { RuntimeProviderShape, ServiceRuntimeInfo } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makeTestStateStore, recordInterruptedPublication } from "@lando/state-store/testing";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { Effect } from "effect";
import type { VolumeHolder } from "../src/ephemeral-data-helpers.ts";
import { dataHelperImage } from "../src/helper-images.ts";
import { finishInterruptedPublication } from "../src/interrupted-publication.ts";
import { APP_LABEL, STORE_LABEL, VOLUME_INSTANCE_LABEL } from "../src/labels.ts";
import { type QuietVolumePurpose, proveQuietVolume } from "../src/quiet-volume.ts";
import { STORAGE_SCOPE_LABEL } from "../src/volume-classes.ts";
import { volumeOwnershipLabels } from "../src/volume-ownership.ts";

const store: DataStorePlan = { name: "db-data", scope: "service", kind: "data" };
const db = ServiceName.make("db");
const service = (name: string, provenance?: Record<string, unknown>) => {
  const fixture = makeServicePlanFixture({
    name: ServiceName.make(name),
    mounts: [{ type: "volume", store: store.name, target: PortablePath.make("/data"), readOnly: false }],
  });
  return provenance === undefined ? fixture : { ...fixture, provenance };
};
const plan: AppPlan = makeAppPlanFixture({
  services: {
    [db]: service("db"),
    [ServiceName.make("db-schedule")]: service("db-schedule", { clonedBy: { from: "db" } }),
    [ServiceName.make("reports")]: service("reports"),
  },
  stores: [store],
  primaryService: db,
});
const appRoot = planAppIdentity(plan).appRoot;
const key = "coord:db-data";
const ref = { app: planDataId(plan), store: store.name, scope: store.scope };

const ask = async (input: {
  readonly holders: readonly VolumeHolder[];
  readonly status?: ServiceRunStatus;
}) => {
  const inspected: string[] = [];
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: plan.provider,
    capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
    pullArtifact: ({ ref: image }) =>
      Effect.succeed({ providerId: ProviderId.make("test"), ref: image, digest: dataHelperImage.digest }),
    locateVolume: () =>
      Effect.succeed({
        coordinationKey: key,
        nativeName: store.name,
        presence: "present",
        identity: {
          coordinationKey: key,
          nativeName: store.name,
          generation: "gen-1",
          ownerRoot: appRoot,
          origin: "created",
        },
        labels: {
          [APP_LABEL]: planDataId(plan),
          [STORE_LABEL]: store.name,
          [STORAGE_SCOPE_LABEL]: store.scope,
          [VOLUME_INSTANCE_LABEL]: "gen-1",
          ...volumeOwnershipLabels(plan, store),
        },
      }),
    volumeHolders: () => Effect.succeed(input.holders),
    inspect: (selector) =>
      Effect.sync((): ServiceRuntimeInfo => {
        inspected.push(String(selector.service));
        const status = selector.service === db ? "absent" : (input.status ?? "running");
        return {
          app: selector.app,
          appRoot,
          service: selector.service,
          providerId: plan.provider,
          status,
          ...(status === "absent" ? {} : { containerId: `${selector.service}-container` }),
          publications: { status: "missing" },
          mounts: { status: "missing" },
        };
      }),
    run: () => Effect.succeed({ exitCode: 0, stdout: "lando-volume-reconcile:nothing-to-do\n", stderr: "" }),
  };
  const prove = (purpose: QuietVolumePurpose) =>
    proveQuietVolume({
      provider,
      plan,
      service: db,
      store,
      expected: { coordinationKey: key, nativeName: store.name },
      occupant: { kind: "none" },
      purpose,
    });
  const state = makeTestStateStore().service;
  return Effect.runPromise(
    Effect.gen(function* () {
      const read = yield* prove("read");
      const readInspects = inspected.splice(0).length - 1;
      const replace = yield* prove("replace");
      yield* recordInterruptedPublication(state, { key, nativeName: store.name });
      const finished = yield* withPhysicalVolumeLock(
        state,
        { key, name: store.name, mode: "exclusive" },
        finishInterruptedPublication({ stateStore: state, provider, plan, ref, coordinationKey: key }),
      );
      return { read, replace, finished, readInspects };
    }),
  );
};

const sidecar = { id: "db-schedule-container", name: "app-db-schedule-1" };
const sharer = { id: "reports-container", name: "app-reports-1" };
const foreign = { id: "adminer-id", name: "adminer" };

test("a running generated companion never blocks", async () => {
  const result = await ask({ holders: [sidecar] });
  expect(result.read.kind).toBe("quiet");
  expect(result.replace.kind).toBe("quiet");
  expect(result.finished.kind).toBe("reconciled");
});

test("a stopped container never blocks and costs no plan inspection", async () => {
  const result = await ask({ holders: [{ ...foreign, idle: true }] });
  expect(result.read.kind).toBe("quiet");
  expect(result.replace.kind).toBe("quiet");
  expect(result.finished.kind).toBe("reconciled");
  expect(result.readInspects).toBe(0);
});

test("any other executing container blocks both purposes and the finisher alike", async () => {
  const result = await ask({ holders: [sidecar, foreign] });
  const refused = { kind: "refused", holders: [foreign] };
  expect(result.read).toMatchObject({ ...refused, reason: "volume-held" });
  expect(result.replace).toMatchObject({ ...refused, reason: "volume-held" });
  expect(result.finished).toMatchObject({ ...refused, reason: "held" });
});

test.each(["running", "paused", "restarting", "unknown"] as const)(
  "the app's own %s service may share a read but blocks a replacement",
  async (status) => {
    const result = await ask({ holders: [sharer], status });
    const holders = [{ ...sharer, service: ServiceName.make("reports") }];
    expect(result.read.kind).toBe("quiet");
    expect(result.replace).toEqual({ kind: "refused", reason: "volume-held", holders });
    expect(result.finished).toEqual({ kind: "refused", reason: "held", holders });
  },
);

test("the app's own service that inspects as stopped does not block, even if the listing missed it", async () => {
  const result = await ask({ holders: [sharer], status: "exited" });
  expect(result.replace.kind).toBe("quiet");
  expect(result.finished.kind).toBe("reconciled");
});
