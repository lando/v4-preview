import { expect, test } from "bun:test";
import { StateStoreError, VolumeOperationError, newerStateRemediation } from "@lando/sdk/errors";
import { AbsolutePath, AppId, ProviderId, type VolumeIdentity } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { VolumeReceipts, physicalVolumeLockKey } from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { VOLUME_PUBLICATION_VERSION } from "@lando/state-store/volume-publication";
import { Effect, Schema } from "effect";
import type { EngineHttpRequest, EngineHttpResponse } from "../src/engine-api.ts";
import { volumeInUseRemediation } from "../src/ephemeral-data-helpers.ts";
import { VOLUME_INSTANCE_LABEL } from "../src/labels.ts";
import { type VolumeDeletionCandidate, deleteVolumeSnapshot } from "../src/teardown-volumes.ts";

const name = "myapp--db";
const key = JSON.stringify(["endpoint:test", name]);
const appId = AppId.make("myapp");
const ownerRoot = AbsolutePath.make("/apps/myapp");
const generation = "gen-1";

const labelsFor = (instanceGeneration: string) => ({
  [VOLUME_INSTANCE_LABEL]: instanceGeneration,
  "dev.lando.app": String(appId),
});

const candidate = (overrides: Partial<VolumeDeletionCandidate> = {}): VolumeDeletionCandidate => ({
  key,
  name,
  generation,
  appId,
  volumeClass: "data",
  ownerRoot,
  shared: false,
  matches: (labels) => labels["dev.lando.app"] === String(appId),
  ...overrides,
});

const runRecheck = (input: {
  readonly target: VolumeDeletionCandidate;
  readonly state?: ReturnType<typeof makeTestStateStore>;
  readonly inspectStatus: 200 | 404;
  readonly inspectGeneration?: string;
  readonly deleteStatus?: number;
}) =>
  Effect.gen(function* () {
    const state = input.state ?? makeTestStateStore();
    const settled: VolumeIdentity[] = [];
    const receipts = VolumeReceipts.of({
      settleGone: (identity) =>
        Effect.sync(() => {
          settled.push(identity);
        }),
      settleAbsent: () => Effect.void,
    });
    const requests: string[] = [];
    const request = (request: EngineHttpRequest): Effect.Effect<EngineHttpResponse> => {
      requests.push(request.method);
      if (request.method === "GET")
        return Effect.succeed(
          input.inspectStatus === 404
            ? { status: 404, body: "" }
            : {
                status: 200,
                body: JSON.stringify({
                  Name: input.target.name,
                  Labels: labelsFor(input.inspectGeneration ?? input.target.generation),
                }),
              },
        );
      return Effect.succeed({ status: input.deleteStatus ?? 404, body: "" });
    };
    const result = yield* deleteVolumeSnapshot(
      {
        request,
        ctx: { providerId: ProviderId.make("test"), remediation: "Retry cleanup.", env: {} },
      },
      [input.target],
    ).pipe(Effect.provide(state.layer), Effect.provideService(VolumeReceipts, receipts));
    return { result, settled, requests };
  });

const newerPublication = async () => {
  const state = makeTestStateStore();
  const version = VOLUME_PUBLICATION_VERSION + 1;
  const bucket = await Effect.runPromise(
    state.service.open({
      root: "userData",
      namespace: "volume-publication",
      key: `${physicalVolumeLockKey(key)}.json`,
      schema: Schema.Unknown,
      version,
    }),
  );
  await Effect.runPromise(bucket.set({}));
  const remediation = newerStateRemediation({
    path: bucket.path,
    storedVersion: version,
    supportedVersion: VOLUME_PUBLICATION_VERSION,
  });
  return { state, remediation };
};

test("a newer publication blocks volume removal with the original store failure and upgrade advice", async () => {
  const { state, remediation } = await newerPublication();
  const failure = await Effect.runPromise(
    Effect.flip(runRecheck({ state, target: candidate(), inspectStatus: 404 })),
  );
  expect(failure).toBeInstanceOf(VolumeOperationError);
  expect(failure.cause).toBeInstanceOf(StateStoreError);
  expect(failure.cause).toMatchObject({ reason: "newer-version", remediation });
  expect(failure.remediation).toBe(remediation);
});

test("a skipped shared cache reports upgrade advice for its newer publication", async () => {
  const { state, remediation } = await newerPublication();
  const target = candidate({ shared: true, volumeClass: "cache" });
  const { result, settled } = await Effect.runPromise(runRecheck({ state, target, inspectStatus: 200 }));
  expect(result.skipped).toMatchObject([{ resource: name, errorTag: "VolumeOperationError", remediation }]);
  expect(result.skipped[0]?.reason).toContain(remediation.replace(/\.$/u, ""));
  expect(settled).toEqual([]);
});

test("a volume absent at the recheck retires its creation receipt without a skip", async () => {
  const { result, settled, requests } = await Effect.runPromise(
    runRecheck({ target: candidate(), inspectStatus: 404 }),
  );

  expect(requests).toEqual(["GET"]);
  expect(result.skipped).toEqual([]);
  expect(result.retired.has(name)).toBe(true);
  expect(result.volumesRemoved).toEqual({ data: 0, cache: 0 });
  expect(settled).toEqual([
    {
      coordinationKey: key,
      nativeName: name,
      generation,
      ownerRoot,
      origin: "created",
    },
  ]);
});

test("a volume with a different generation at the recheck is skipped and keeps its receipt", async () => {
  const { result, settled, requests } = await Effect.runPromise(
    runRecheck({ target: candidate(), inspectStatus: 200, inspectGeneration: "gen-2" }),
  );

  expect(requests).toEqual(["GET"]);
  expect(result.skipped).toEqual([
    { appId, kind: "volume", resource: name, reason: "volume changed after enumeration" },
  ]);
  expect(result.retired.size).toBe(0);
  expect(settled).toEqual([]);
});

test("a volume whose ownership no longer matches at the recheck is skipped and kept", async () => {
  const { result, settled, requests } = await Effect.runPromise(
    runRecheck({ target: candidate({ matches: () => false }), inspectStatus: 200 }),
  );

  expect(requests).toEqual(["GET"]);
  expect(result.skipped).toEqual([
    { appId, kind: "volume", resource: name, reason: "volume changed after enumeration" },
  ]);
  expect(result.retired.size).toBe(0);
  expect(settled).toEqual([]);
});

test("a message-only in-use delete keeps its holders and in-use remediation", async () => {
  const redactor = {
    redactString: (value: string) => value,
    redactPrefix: (value: string) => ({ text: value, open: undefined }),
    redactValue: (value: unknown) => value,
  } satisfies Redactor;
  const holder = {
    Id: "holder-id",
    Names: ["/running-holder"],
    State: "running",
    Labels: {},
    Mounts: [{ Type: "volume", Name: name }],
  };
  const failure = await Effect.runPromise(
    deleteVolumeSnapshot(
      {
        ctx: { providerId: ProviderId.make("test"), remediation: "Retry cleanup.", env: {}, redactor },
        endpointNamespace: "test-daemon",
        request: (request: EngineHttpRequest) =>
          Effect.suspend(() => {
            if (request.method === "GET" && request.path.startsWith("/containers/json?"))
              return Effect.succeed({ status: 200, body: JSON.stringify([holder]) });
            if (request.method === "GET")
              return Effect.succeed({
                status: 200,
                body: JSON.stringify({ Name: name, Labels: labelsFor(generation) }),
              });
            return Effect.succeed({ status: 500, body: "volume is in use" });
          }),
      },
      [candidate()],
    ).pipe(
      Effect.provide(makeTestStateStore().layer),
      Effect.provideService(
        VolumeReceipts,
        VolumeReceipts.of({
          settleGone: () => Effect.void,
          settleAbsent: () => Effect.void,
        }),
      ),
      Effect.flip,
    ),
  );
  expect(failure).toMatchObject({ _tag: "ProviderUnavailableError", operation: "bringDown.volume" });
  expect(failure.message).toContain("running-holder (holder-id)");
  expect(failure.remediation).toBe(volumeInUseRemediation(redactor));
});

test("a shared cache gone at the recheck retires the same way as one whose delete returns not-found", async () => {
  const share = candidate({
    key: JSON.stringify(["endpoint:test", "shared--cache"]),
    name: "shared--cache",
    volumeClass: "cache",
    shared: true,
    matches: () => true,
  });
  const absent = await Effect.runPromise(runRecheck({ target: share, inspectStatus: 404 }));
  const removedAfterRecheck = await Effect.runPromise(
    runRecheck({ target: share, inspectStatus: 200, deleteStatus: 404 }),
  );

  const summarized = (outcome: typeof absent) => ({
    retired: [...outcome.result.retired],
    skipped: outcome.result.skipped,
    volumesRemoved: outcome.result.volumesRemoved,
    settled: outcome.settled,
  });
  expect(summarized(removedAfterRecheck)).toEqual(summarized(absent));
  expect(summarized(absent)).toEqual({
    retired: [share.name],
    skipped: [],
    volumesRemoved: { data: 0, cache: 0 },
    settled: [
      {
        coordinationKey: share.key,
        nativeName: share.name,
        generation: share.generation,
        ownerRoot: share.ownerRoot,
        origin: "created",
      },
    ],
  });
  expect(absent.requests).toEqual(["GET"]);
  expect(removedAfterRecheck.requests).toEqual(["GET", "DELETE"]);
});
