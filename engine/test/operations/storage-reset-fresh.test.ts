import { expect, test } from "bun:test";
import type { EngineHttpApi, EngineHttpResponse } from "@lando/container-runtime/engine-api";
import { makePodmanStorageIdentity } from "@lando/container-runtime/podman/storage-identity";
import {
  activePodmanStorageIdentity,
  appStorageActivationMember,
  withTeardownStorage,
} from "@lando/container-runtime/provider-assembly";
import { Effect } from "effect";
import { previewAppStorageReset, resetAppStorage } from "../../src/operations/storage-reset-app.ts";
import { EngineRecords } from "../../src/providers/engine-records.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { web } from "./start-progress-topology-support.ts";
import { desired, fixture, resetProvider, volume, webStore } from "./storage-reset-app-support.ts";

const request = { services: [web.name], scope: { kind: "service" } } as const;
const endpoint = "unix:///reset-fixture.sock";
const winner = podmanStorage(endpoint, true);
const missing = { status: 404, body: "" };

const setup = ({
  observed = false,
  unknownVolume = false,
  inventory = false,
}: {
  readonly observed?: boolean;
  readonly unknownVolume?: boolean;
  readonly inventory?: boolean;
} = {}) => {
  let response: EngineHttpResponse = observed ? winner.response : missing;
  let runtimeIdentity = endpoint;
  const marker = makePodmanStorageIdentity(
    {
      request: ({ method, path }) =>
        Effect.sync(() => {
          if (method === "GET" && path === winner.path) return response;
          if (method === "POST" && path === "/volumes/create") {
            response = winner.response;
            return { status: 409, body: "" };
          }
          throw new TypeError(`Unexpected marker request: ${method} ${path}`);
        }),
    } satisfies EngineHttpApi,
    endpoint,
    { providerId: desired.provider },
  );
  const provider = resetProvider();
  const reclaim = new Set<string>();
  const f = fixture({
    prior: null,
    provider,
    harness: {
      selectProvider: () =>
        Effect.succeed({
          ...provider,
          id: desired.provider,
          runtimeIdentity,
          ...(observed ? { engineIdentity: winner.identity } : {}),
          readEngineIdentity: marker.read().pipe(Effect.orElseSucceed(() => undefined)),
          ...appStorageActivationMember((_, body) =>
            marker
              .ensure()
              .pipe(
                Effect.flatMap((identity) =>
                  withTeardownStorage({ providerId: desired.provider, identity }, body),
                ),
              ),
          ),
          locateVolume: (ref, options) =>
            provider
              .locateVolume(ref, options)
              .pipe(
                Effect.map((found) =>
                  unknownVolume && ref.store === webStore
                    ? { coordinationKey: found.coordinationKey, nativeName: found.nativeName }
                    : found,
                ),
              ),
          volumeHolders: (ref, options) =>
            Effect.sync(() => {
              if (options?.reclaimStaleHelpers === true) reclaim.add(ref.store);
            }).pipe(Effect.andThen(provider.volumeHolders(ref, options))),
        }),
    },
  });
  const records = EngineRecords.of({
    groups: () => Effect.succeed(inventory ? [{ engine: winner.identity, resources: [] }] : []),
    forget: () => Effect.die(new TypeError("Reset must not forget inventory")),
    observe: Effect.die(new TypeError("Unexpected inventory observation")),
  });
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(EngineRecords, records), Effect.provide(f.layer));
  return {
    ...f,
    run,
    reclaim,
    readMarker: () => Effect.runPromise(marker.read()),
    replaceMarker: (next: EngineHttpResponse) => {
      response = next;
    },
    switchEndpoint: () => {
      runtimeIdentity = "unix:///other-reset-fixture.sock";
    },
    seedVolume: () =>
      f
        .seed()
        .then(() =>
          Effect.runPromise(
            provider.bringDown({ app: desired.id, plan: desired }, { containers: "remove", volumes: false }),
          ),
        ),
    seedHolder: () =>
      Effect.runPromise(
        Effect.scoped(
          provider.apply(
            {
              ...desired,
              stores: [],
              services: { [web.name]: { ...web, mounts: [] } },
            },
            { reconcile: false },
          ),
        ),
      ),
    presence: () => Effect.runPromise(provider.locateVolume(volume(webStore), { metadataOnly: true })),
  };
};

test.each(["without review", "after review"] as const)(
  "first selected reset starts web on freshly created storage %s",
  async (mode) => {
    const f = setup();
    const reviewed =
      mode === "after review"
        ? await Effect.runPromise(f.run(previewAppStorageReset(request, f.target)))
        : undefined;
    if (reviewed !== undefined)
      expect(reviewed.volumes).toEqual([{ store: webStore, previous: { kind: "absent" } }]);
    expect(await f.readMarker()).toBeUndefined();
    let activatedWith: string | undefined;

    const result = await Effect.runPromise(
      f.run(
        resetAppStorage(request, f.target, undefined, {
          ...(reviewed === undefined ? {} : { reviewed }),
          beforeStart: activePodmanStorageIdentity(desired.provider).pipe(
            Effect.tap((identity) =>
              Effect.sync(() => {
                activatedWith = identity?.fingerprint;
              }),
            ),
            Effect.asVoid,
          ),
        }),
      ),
    );

    expect(activatedWith).toEqual(winner.identity.fingerprint);
    expect(result.storage.reset).toMatchObject([{ store: webStore, previous: "absent", fresh: "created" }]);
    expect(await f.inspect(web.name)).toMatchObject({ status: "running" });
  },
);

test.each(["present volume", "unknown volume", "app container", "lost marker", "inventory"] as const)(
  "first reset cannot initialize storage with %s",
  async (scenario) => {
    const f = setup({
      observed: scenario === "lost marker",
      unknownVolume: scenario === "unknown volume",
      inventory: scenario === "inventory",
    });
    if (scenario === "present volume") await f.seedVolume();
    if (scenario === "app container") await f.seedHolder();
    if (scenario === "lost marker") f.replaceMarker(missing);
    const observed = () =>
      Promise.all([
        f.presence(),
        Effect.runPromise(f.provider.list({ app: desired.id, includeUnplanned: true })),
      ]);
    const before = await observed();

    const error = await Effect.runPromise(Effect.flip(f.run(resetAppStorage(request, f.target))));

    switch (scenario) {
      case "inventory":
        expect(error).toMatchObject({ _tag: "AppPlacementError" });
        break;
      case "lost marker":
        expect(error).toMatchObject({ _tag: "ProviderUnavailableError", operation: "storage-reset" });
        break;
      case "app container":
        expect(error).toMatchObject({ _tag: "ServiceStorageResetError", reason: "unexpected-holder" });
        break;
      case "present volume":
      case "unknown volume":
        expect(error).toMatchObject({ _tag: "ServiceStorageResetError", reason: "unproven-volume" });
        break;
      default:
        scenario satisfies never;
    }
    expect(await f.readMarker()).toBeUndefined();
    expect(await observed()).toEqual(before);
    expect([...f.reclaim]).toEqual([]);
  },
);

test.each(["marker appears", "endpoint changes"] as const)(
  "absence-only review does not transfer when the %s while prompting",
  async (scenario) => {
    const f = setup();
    const reviewed = await Effect.runPromise(f.run(previewAppStorageReset(request, f.target)));
    if (scenario === "marker appears") f.replaceMarker(winner.response);
    else f.switchEndpoint();

    const error = await Effect.runPromise(
      Effect.flip(f.run(resetAppStorage(request, f.target, undefined, { reviewed }))),
    );

    expect(error).toMatchObject({ _tag: "ServiceStorageResetError", reason: "selection-changed" });
    expect(await f.presence()).toMatchObject({ presence: "absent" });
    expect([...f.reclaim]).toEqual([]);
  },
);

test("a malformed marker refuses first reset through the provider's strict activation read", async () => {
  const f = setup();
  const malformed = { status: 200, body: "{}" };
  f.replaceMarker(malformed);

  const error = await Effect.runPromise(Effect.flip(f.run(resetAppStorage(request, f.target))));

  expect(error).toMatchObject({ _tag: "ProviderUnavailableError", operation: "storage-identity" });
  expect(await f.presence()).toMatchObject({ presence: "absent" });
  expect([...f.reclaim]).toEqual([]);
});
