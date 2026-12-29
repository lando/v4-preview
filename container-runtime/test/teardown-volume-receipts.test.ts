import { expect, test } from "bun:test";
import { ProviderUnavailableError, StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, ProviderId, type VolumeIdentity, appIdentityKey } from "@lando/sdk/schema";
import { StateStore, VolumeReceipts } from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Exit } from "effect";
import { VOLUME_INSTANCE_LABEL } from "../src/labels.ts";
import { makeOwnedResourcesCleanup } from "../src/resource-cleanup.ts";
import { makeResourceOwnershipStore } from "../src/resource-ownership.ts";
import { volumeCreationLabels } from "../src/volume-creation.ts";

const root = AbsolutePath.make("/apps/receipts");
const providerId = ProviderId.make("test");
const appId = AppId.make("receipts");
const owner = { appRoot: root, providerId, appId, ownerKey: appIdentityKey("owner", root) };
const data = { name: "database", kind: "data", scope: "app" } as const;
const labels = {
  ...volumeCreationLabels({ root, provider: providerId, id: appId, extensions: {} }, data),
  [VOLUME_INSTANCE_LABEL]: "current-generation",
};
const key = JSON.stringify(["endpoint:test-daemon", data.name]);

const recordingReceipts = () => {
  const retired: string[] = [];
  const settledGone: VolumeIdentity[] = [];
  const settledAbsent: Array<{
    readonly coordinationKey: string;
    readonly nativeName: string;
    readonly ownerRoot: AbsolutePath;
  }> = [];
  const service = VolumeReceipts.of({
    settleGone: (identity) =>
      Effect.sync(() => {
        settledGone.push(identity);
      }),
    settleAbsent: (volume) =>
      Effect.sync(() => {
        settledAbsent.push(volume);
      }),
  });
  return { service, settledGone, settledAbsent, retired };
};

const destroyVolumes = (input: {
  readonly inspect: (call: number) => Readonly<Record<string, string>> | undefined;
  readonly delete?: () => { readonly status: number; readonly body: string };
  readonly store?: {
    readonly name: string;
    readonly kind: "data" | "cache";
    readonly scope: "app" | "global";
  };
  readonly receipts?: ReturnType<typeof recordingReceipts>;
  readonly failSettle?: "info" | "get" | "http" | "lock" | "no-state";
}) =>
  Effect.gen(function* () {
    const store = input.store ?? data;
    const shared = store.scope === "global";
    const state = makeTestStateStore();
    let inspections = 0;
    const cleanup = makeOwnedResourcesCleanup({
      ctx: { providerId, remediation: "Retry cleanup.", env: {} },
      ...(input.failSettle === "info" ? {} : { endpointNamespace: "test-daemon" }),
      store: {
        ...makeResourceOwnershipStore(providerId),
        loadOwned: () =>
          Effect.succeed({
            adoptions: [],
            resources: [
              {
                ...owner,
                identityDigest: store.name,
                kind: "volume",
                nativeName: store.name,
                volumeClass: store.kind,
                volumeScope: store.scope,
              },
            ],
          }),
        retire: (_root, resource) =>
          Effect.sync(() => {
            input.receipts?.retired.push(resource.nativeName);
          }),
      },
      api: {
        request: ({ method, path }) =>
          Effect.suspend(() => {
            if (input.failSettle === "info" && method === "GET" && path === "/info")
              return Effect.fail(
                new ProviderUnavailableError({
                  providerId,
                  operation: "observeVolume",
                  message: "engine info failed",
                  remediation: "Retry cleanup.",
                }),
              );
            if (method === "GET" && path.startsWith("/containers/json?"))
              return Effect.succeed({ status: 200, body: "[]" });
            if (path.startsWith("/volumes/")) {
              if (method === "GET") {
                inspections += 1;
                if (input.failSettle === "http" && inspections === 2)
                  return Effect.succeed({ status: 503, body: "" });
                if (input.failSettle === "get" && inspections === 2)
                  return Effect.fail(
                    new ProviderUnavailableError({
                      providerId,
                      operation: "observeVolume",
                      message: "engine volume inspect failed",
                      remediation: "Retry cleanup.",
                    }),
                  );
                const observed = input.inspect(inspections);
                return Effect.succeed(
                  observed === undefined
                    ? { status: 404, body: "" }
                    : { status: 200, body: JSON.stringify({ Name: store.name, Labels: observed }) },
                );
              }
              return Effect.succeed(input.delete?.() ?? { status: 204, body: "" });
            }
            return Effect.succeed({ status: 404, body: "" });
          }),
      },
    });
    const clean = cleanup(root, { volumes: true, purgeCaches: shared });
    const busy = new StateStoreError({ reason: "lock", operation: "withLock", remediation: "Retry." });
    const effect =
      input.failSettle === "no-state"
        ? clean
        : clean.pipe(
            Effect.provideService(
              StateStore,
              input.failSettle === "lock"
                ? { ...state.service, withLock: () => Effect.fail(busy) }
                : state.service,
            ),
          );
    const result = yield* input.receipts === undefined
      ? effect
      : effect.pipe(Effect.provideService(VolumeReceipts, input.receipts.service));
    return { result, key };
  });

test("removing a volume retires its exact candidate generation", async () => {
  const receipts = recordingReceipts();
  const { result } = await Effect.runPromise(destroyVolumes({ inspect: () => labels, receipts }));

  expect(result.volumesRemoved).toEqual({ data: 1, cache: 0 });
  expect(receipts.settledGone).toEqual([
    {
      coordinationKey: key,
      nativeName: data.name,
      generation: "current-generation",
      ownerRoot: root,
      origin: "created",
    },
  ]);
  expect(receipts.settledAbsent).toEqual([]);
});

test("a delete that answers not-found retires its exact candidate generation", async () => {
  const receipts = recordingReceipts();
  const { result } = await Effect.runPromise(
    destroyVolumes({
      inspect: () => labels,
      delete: () => ({ status: 404, body: "" }),
      receipts,
    }),
  );

  expect(result.volumesRemoved).toEqual({ data: 0, cache: 0 });
  expect(receipts.settledGone).toEqual([
    {
      coordinationKey: key,
      nativeName: data.name,
      generation: "current-generation",
      ownerRoot: root,
      origin: "created",
    },
  ]);
});

test("an absent volume retires through settleAbsent with its key, name, and owner root", async () => {
  const receipts = recordingReceipts();
  const { result } = await Effect.runPromise(destroyVolumes({ inspect: () => undefined, receipts }));

  expect(result.volumesRemoved).toEqual({ data: 0, cache: 0 });
  expect(result.skipped ?? []).toEqual([]);
  expect(receipts.retired).toEqual([data.name]);
  expect(receipts.settledGone).toEqual([]);
  expect(receipts.settledAbsent).toEqual([{ coordinationKey: key, nativeName: data.name, ownerRoot: root }]);
});

test.each(["info", "get", "http", "lock", "no-state"] as const)(
  "cleanup refuses an unverified inventory absence (%s) without settling receipts",
  async (failSettle) => {
    const receipts = recordingReceipts();
    const result = await Effect.runPromise(
      Effect.result(destroyVolumes({ inspect: () => undefined, receipts, failSettle })),
    );
    expect(receipts.retired).toEqual([]);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ProviderUnavailableError", operation: "bringDown.volume" },
    });
    expect(receipts.settledGone).toEqual([]);
    expect(receipts.settledAbsent).toEqual([]);
  },
);

test("a volume changed after enumeration is skipped without settling its receipt", async () => {
  const receipts = recordingReceipts();
  const { result } = await Effect.runPromise(
    destroyVolumes({
      inspect: (call) =>
        call === 1 ? labels : { ...labels, [VOLUME_INSTANCE_LABEL]: "replacement-generation" },
      receipts,
    }),
  );

  expect(result.volumesRemoved).toEqual({ data: 0, cache: 0 });
  expect(result.skipped).toEqual([
    { appId, kind: "volume", resource: data.name, reason: "volume changed after enumeration" },
  ]);
  expect(receipts.settledGone).toEqual([]);
});

test("a volume held at delete fails teardown without settling its receipt", async () => {
  const receipts = recordingReceipts();
  const exit = await Effect.runPromise(
    Effect.exit(
      destroyVolumes({
        inspect: () => labels,
        delete: () => ({ status: 409, body: "volume is in use" }),
        receipts,
      }),
    ),
  );

  expect(Exit.isFailure(exit)).toBe(true);
  expect(receipts.settledGone).toEqual([]);
});

test("removal succeeds when no receipt port is in context", async () => {
  const { result } = await Effect.runPromise(destroyVolumes({ inspect: () => labels }));

  expect(result.volumesRemoved).toEqual({ data: 1, cache: 0 });
});

test("an absent shared cache leaves its receipt to the class owner", async () => {
  const receipts = recordingReceipts();
  const cache = { name: "npm-cache", kind: "cache", scope: "global" } as const;
  const { result } = await Effect.runPromise(
    destroyVolumes({
      inspect: () => undefined,
      store: cache,
      receipts,
    }),
  );

  expect(result.volumesRemoved).toEqual({ data: 0, cache: 0 });
  expect(receipts.settledGone).toEqual([]);
  expect(receipts.settledAbsent).toEqual([]);
});
