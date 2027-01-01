import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, ServiceName, appliedPlanRecord } from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { withAppStorageActivation, withAppStorageMutation } from "../src/provider-assembly.ts";
import {
  endpoint,
  firstUuid,
  fixture,
  markerName,
  otherUuid,
  plan,
  providerId,
} from "./support/container-provider-storage-placement-fixture.ts";

test("artifact removal reports absence twice without creating or requiring a storage marker", async () => {
  const native = fixture(undefined);
  const { operations } = native.assemble();
  const target = { providerId, ref: "missing-image" };

  const first = await Effect.runPromise(operations.removeArtifact(target));
  const second = await Effect.runPromise(operations.removeArtifact(target));

  expect([first, second]).toEqual([{ kind: "absent" }, { kind: "absent" }]);
  expect(native.requests).toEqual(["GET /images/missing-image/json", "GET /images/missing-image/json"]);
});

test("artifact removal never sends a delete for a present image on an unverified store", async () => {
  const native = fixture(undefined, true);
  const { operations } = native.assemble();

  const result = await Effect.runPromise(
    Effect.result(operations.removeArtifact({ providerId, ref: "existing-image" })),
  );

  expect(result).toMatchObject({ _tag: "Failure" });
  expect(native.requests).toEqual(["GET /images/existing-image/json", `GET /volumes/${markerName}`]);
});

test.each(["activation", "standalone"] as const)(
  "#4139 first %s build protects cleanup after a failed build leaves a tagged image",
  async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "lando-first-build-"));
    try {
      const native = fixture(undefined);
      const { operations } = native.assemble();
      const service = ServiceName.make("web");
      const buildPlan = makeAppPlanFixture({
        ...plan,
        services: {
          [service]: makeServicePlanFixture({
            name: service,
            provider: providerId,
            artifact: {
              kind: "build",
              context: AbsolutePath.make(directory),
              specInline: "FROM scratch\n",
            },
          }),
        },
      });
      const ref = "fixture-first-build";
      const attempt = Effect.gen(function* () {
        const build = yield* Effect.result(
          operations.buildArtifact({
            app: buildPlan.id,
            service,
            plan: buildPlan,
            buildKey: "fixture",
            ref,
            labels: {},
          }),
        );
        const removal = yield* Effect.result(operations.removeArtifact({ providerId, ref }));
        return { build, removal };
      });

      const result = await Effect.runPromise(
        Effect.scoped(
          mode === "activation" ? withAppStorageActivation(operations, buildPlan, attempt) : attempt,
        ),
      );

      expect(result.build).toMatchObject({ _tag: "Failure", failure: { operation: "buildArtifact" } });
      expect(await Effect.runPromise(native.inventoryFor().load(buildPlan.root))).toBeUndefined();
      const markerCreate = native.writes.indexOf("/volumes/create");
      const build = native.writes.findIndex((path) => path.startsWith("/build?"));
      expect(build).not.toBe(-1);
      if (mode === "activation") {
        expect(markerCreate).toBe(0);
        expect(build).toBe(1);
        expect(result.removal).toMatchObject({ _tag: "Success", success: { kind: "removed" } });
      } else {
        expect(markerCreate).toBe(-1);
        expect(result.removal).toMatchObject({ _tag: "Failure", failure: { operation: "storage-identity" } });
        expect(native.writes.every((path) => !path.startsWith("/images/"))).toBe(true);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test.each(["unbound inventory", "legacy plan"] as const)(
  "#4139 activation refuses a %s before the first build or hook",
  async (holding) => {
    const native = fixture(holding === "legacy plan" ? firstUuid : undefined);
    const { operations } = native.assemble();
    if (holding === "unbound inventory") {
      await Effect.runPromise(native.inventoryFor().prepare(plan));
    } else {
      native.seedPlan({
        ...appliedPlanRecord(plan),
        engineIdentity: { fingerprint: "a".repeat(64), endpoint },
      });
    }

    const result = await Effect.runPromise(
      Effect.result(withAppStorageActivation(operations, plan, Effect.die("unverified activation ran"))),
    );

    expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "storage-identity" } });
    expect(native.requests).toEqual([`GET /volumes/${markerName}`]);
  },
);

test("#4139 a provider reselected during activation cannot delete at a replacement store", async () => {
  const native = fixture(firstUuid, true);
  const initial = native.assemble().operations;

  const result = await Effect.runPromise(
    Effect.result(
      withAppStorageActivation(
        initial,
        plan,
        Effect.gen(function* () {
          native.switchStore();
          const reselected = native.assemble().operations;
          return yield* reselected.removeArtifact({ providerId, ref: "existing-image" });
        }),
      ),
    ),
  );

  expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "storage-identity" } });
  expect(native.writes).toEqual([]);
});

const eventImage = { ref: "docker.io/library/alpine:3.20", policy: "always" } as const;

test.each(["cold", "already prepared", "missing marker", "failed launch"] as const)(
  "ephemeral event image preparation on a managed runtime: %s",
  async (state) => {
    const native = fixture(state === "missing marker" ? undefined : firstUuid, true);
    const engineIdentity = await Effect.runPromise(fixture(firstUuid).podmanStorage.read());
    if (engineIdentity === undefined) throw new Error("Fixture needs a recorded storage marker");
    native.seedPlan({ ...appliedPlanRecord(plan), engineIdentity });
    if (state !== "already prepared") native.stopRuntime();
    const launchFailure = new ProviderUnavailableError({
      providerId,
      operation: "ensureReady",
      message: "Fixture could not launch the runtime.",
      remediation: "Repair the fixture runtime.",
    });
    const ready = state === "failed launch" ? Effect.fail(launchFailure) : native.startRuntime;
    const { operations } = native.assemble(false, undefined, {
      beforeArtifactWrite: (effect) => ready.pipe(Effect.andThen(effect)),
    });
    const pull = operations.pullArtifact(eventImage);
    const event = withAppStorageMutation(operations, plan, pull);
    if (event === undefined) throw new Error("The assembled provider must offer a storage mutation scope");

    const result = await Effect.runPromise(Effect.result(event));

    if (state === "failed launch") {
      expect(result._tag === "Failure" ? result.failure : undefined).toBe(launchFailure);
      expect(native.requests).toEqual([]);
      expect(native.writes).toEqual([]);
    } else if (state === "missing marker") {
      expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "storage-identity" } });
      expect(native.writes).toEqual([]);
    } else {
      expect(result).toMatchObject({ _tag: "Success", success: { ref: eventImage.ref } });
      expect(native.requests[0]).toBe(`GET /volumes/${markerName}`);
      expect(native.writes.map((path) => path.split("?")[0])).toEqual(["/libpod/images/pull"]);
    }
  },
);

test.each([
  { holding: "a matching plan and foreign inventory", receipt: true, group: "foreign", marker: true },
  { holding: "a matching plan and unbound inventory", receipt: true, group: "unbound", marker: true },
  { holding: "foreign inventory without a plan", receipt: false, group: "foreign", marker: true },
  { holding: "no marker or records", receipt: false, group: "none", marker: false },
] as const)("event image preparation refuses $holding before writing", async ({ receipt, group, marker }) => {
  const native = fixture(marker ? firstUuid : undefined);
  const { operations } = native.assemble();
  if (receipt) {
    const engineIdentity = await Effect.runPromise(fixture(firstUuid).podmanStorage.read());
    if (engineIdentity === undefined) throw new Error("Fixture needs a recorded storage marker");
    native.seedPlan({ ...appliedPlanRecord(plan), engineIdentity });
  }
  if (group !== "none") {
    const engine =
      group === "foreign" ? await Effect.runPromise(fixture(otherUuid).podmanStorage.read()) : undefined;
    if (group === "foreign" && engine === undefined)
      throw new Error("Fixture needs a foreign storage marker");
    await Effect.runPromise(native.inventoryFor(engine).prepare(plan));
  }

  const pull = operations.pullArtifact(eventImage);
  const result = await Effect.runPromise(
    Effect.result(withAppStorageMutation(operations, plan, pull) ?? pull),
  );

  expect(native.writes).toEqual([]);
  expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "storage-identity" } });
});

test.each(["matching plan", "inventory only", "marker only", "replaced during the step"] as const)(
  "event image preparation on a store with %s",
  async (holding) => {
    const native = fixture(firstUuid);
    const { operations } = native.assemble();
    const engineIdentity = await Effect.runPromise(fixture(firstUuid).podmanStorage.read());
    if (engineIdentity === undefined) throw new Error("Fixture needs a storage marker");
    if (holding === "matching plan") native.seedPlan({ ...appliedPlanRecord(plan), engineIdentity });
    if (holding === "inventory only")
      await Effect.runPromise(native.inventoryFor(engineIdentity).prepare(plan));

    const pull = Effect.gen(function* () {
      if (holding === "replaced during the step") native.switchStore();
      return yield* native.assemble().operations.pullArtifact(eventImage);
    });
    const result = await Effect.runPromise(
      Effect.result(withAppStorageMutation(operations, plan, pull) ?? pull),
    );

    if (holding === "replaced during the step") {
      expect(native.writes).toEqual([]);
      expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "storage-identity" } });
    } else {
      expect(native.requests[0]).toBe(`GET /volumes/${markerName}`);
      expect(result).toMatchObject({ _tag: "Success", success: { ref: eventImage.ref } });
    }
  },
);

test("an event cannot replace the enclosing activation's storage proof with a new marker", async () => {
  const native = fixture(firstUuid);
  const initial = native.assemble().operations;

  const event = Effect.gen(function* () {
    native.switchStore();
    const reselected = { ...native.assemble().operations };
    const prepare = reselected
      .findArtifact({ ref: eventImage.ref })
      .pipe(Effect.andThen(reselected.pullArtifact(eventImage)));
    return yield* withAppStorageMutation(reselected, plan, prepare) ?? prepare;
  });
  const result = await Effect.runPromise(Effect.result(withAppStorageActivation(initial, plan, event)));

  expect(native.requests.filter((request) => request.includes("/images/"))).toEqual([]);
  expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "storage-identity" } });
});
