import { isPodmanStorageIdentity } from "@lando/sdk/engine-placement";
import { type ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { type AppId, type AppPlanBase, type EngineIdentity, appliedPlanRecord } from "@lando/sdk/schema";
import { Context, Effect, Stream } from "effect";
import type {
  EngineApiClient,
  EngineHttpApi,
  EngineHttpRequest,
  ProviderErrorContext,
} from "./engine-api.ts";
import { foreignEngineDiagnosis } from "./engine-identity.ts";
import type { makePodmanStorageIdentity } from "./podman/storage-identity.ts";
import type { InventoryGroup } from "./resource-ownership-inventory.ts";

export type PodmanStorageIdentity = ReturnType<
  typeof makePodmanStorageIdentity<ProviderUnavailableError | ProviderInternalError>
>;

type StorageProof = { readonly providerId: string; readonly identity: EngineIdentity };

const PodmanStorageProof = Context.Reference<ReadonlyMap<string, EngineIdentity>>(
  "@lando/container-runtime/PodmanStorageProof",
  { defaultValue: () => new Map<string, EngineIdentity>() },
);

export const activePodmanStorageIdentity = (providerId: string) =>
  Effect.map(PodmanStorageProof, (proofs) => {
    const identity = proofs.get(providerId);
    return isPodmanStorageIdentity(identity) ? identity : undefined;
  });

export const storageIdentityRefusal = (
  providerId: string,
  recorded?: EngineIdentity,
  current?: EngineIdentity,
) =>
  new ProviderUnavailableError({
    providerId,
    operation: "storage-identity",
    ...(recorded === undefined || (current === undefined && isPodmanStorageIdentity(recorded))
      ? {
          message: "Podman storage identity is missing from the engine or from Lando's recorded ownership.",
          remediation:
            current === undefined
              ? "Restore the original engine connection and retry. Keep Lando's ownership records until the live storage marker can be verified."
              : "Recover the original engine and ownership records, or explicitly forget the old records without removing any native resources.",
        }
      : foreignEngineDiagnosis({
          providerId,
          recorded,
          current,
          forget:
            current === undefined
              ? "Keep Lando's ownership records until the engine identity can be verified."
              : "If the original storage cannot be recovered, explicitly forget its Lando records without removing native resources.",
        })),
  });

const bindProof = ({ providerId, identity }: StorageProof) =>
  Effect.flatMap(
    PodmanStorageProof,
    (proofs): Effect.Effect<ReadonlyMap<string, EngineIdentity>, ProviderUnavailableError> => {
      const active = proofs.get(providerId);
      if (active === undefined) return Effect.succeed(new Map(proofs).set(providerId, identity));
      return active.fingerprint === identity.fingerprint
        ? Effect.succeed(proofs)
        : Effect.fail(storageIdentityRefusal(providerId, active, identity));
    },
  );

/** Keep the classified store bound through provider reselection and native writes. */
export const withTeardownStorage = <A, E, R>(
  proof: StorageProof | undefined,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | ProviderUnavailableError, R> =>
  proof === undefined
    ? body
    : bindProof(proof).pipe(
        Effect.flatMap((proofs) => body.pipe(Effect.provideService(PodmanStorageProof, proofs))),
      );

// Reprove a bound operation on the actual client immediately before dispatching each write.
const guardWrites = (
  api: EngineHttpApi,
  verify: Effect.Effect<"single-dispatch" | "unchanged", ProviderUnavailableError | ProviderInternalError>,
): EngineHttpApi => {
  const prepare = (input: EngineHttpRequest) =>
    input.method === "GET" || input.method === "HEAD"
      ? Effect.succeed(input)
      : Effect.map(
          verify,
          (mode): EngineHttpRequest =>
            mode === "single-dispatch" ? { ...input, retryApiVersion: false } : input,
        );
  const { request, stream } = api;
  return {
    ...api,
    ...(request === undefined
      ? {}
      : {
          request: (input: EngineHttpRequest) => prepare(input).pipe(Effect.flatMap(request)),
        }),
    ...(stream === undefined
      ? {}
      : {
          stream: (input: EngineHttpRequest) => Stream.unwrap(prepare(input).pipe(Effect.map(stream))),
        }),
  };
};

type StorageObservation = {
  readonly providerId: string;
  readonly read: Effect.Effect<EngineIdentity | undefined>;
};

const verifyApprovedStorage = (proof: StorageObservation & { readonly expected: EngineIdentity }) =>
  proof.read.pipe(
    Effect.flatMap((current) =>
      current?.fingerprint === proof.expected.fingerprint
        ? Effect.void
        : Effect.fail(storageIdentityRefusal(proof.providerId, proof.expected, current)),
    ),
  );

export const guardApprovedStorage = (
  api: EngineHttpApi,
  proof: StorageObservation & { readonly expected: EngineIdentity },
): EngineHttpApi =>
  guardWrites(api, verifyApprovedStorage(proof).pipe(Effect.as("single-dispatch" as const)));

/** Mutation-only provider ports must have an operation-bound Podman proof. */
export const guardActivePodmanStorage = (api: EngineHttpApi, storage: StorageObservation) => {
  const verify = Effect.flatMap(activePodmanStorageIdentity(storage.providerId), (expected) =>
    expected === undefined
      ? Effect.fail(storageIdentityRefusal(storage.providerId))
      : verifyApprovedStorage({ ...storage, expected }),
  );
  return { verify, api: guardWrites(api, verify.pipe(Effect.as("single-dispatch" as const))) };
};

export const guardDockerStorage = (api: EngineApiClient, docker: StorageProof): EngineApiClient => ({
  ...guardWrites(
    api,
    Effect.flatMap(activePodmanStorageIdentity(docker.providerId), (active) =>
      active === undefined
        ? Effect.succeed("unchanged" as const)
        : Effect.fail(storageIdentityRefusal(docker.providerId, active, docker.identity)),
    ),
  ),
  info: api.info,
});

export type InventoryRemoval = "planful" | "observed";

export const inventoryStorageClaims = (
  groups: readonly InventoryGroup[],
  app: AppId,
  removal?: {
    readonly kind: InventoryRemoval;
    readonly identity: EngineIdentity;
  },
) => {
  const hasResource = (group: InventoryGroup) => group.resources.some((resource) => resource.appId === app);
  const hasAdoptionReceipt = (group: InventoryGroup) =>
    group.adoptions?.some((batch) => batch.receipts.some((receipt) => receipt.appId === app));
  // Leave other groups to inventory cleanup only when this store holds the app itself.
  // An adoption's previous app ID is a claim to verify, not evidence of a holding.
  const connected =
    removal === undefined
      ? undefined
      : groups.find(
          (group) =>
            group.engine?.fingerprint === removal.identity.fingerprint &&
            (hasResource(group) || (removal.kind === "observed" && hasAdoptionReceipt(group))),
        );
  if (connected !== undefined) return [connected.engine];
  return groups
    .filter(
      (group) =>
        hasResource(group) ||
        hasAdoptionReceipt(group) ||
        group.adoptions?.some((batch) => batch.previousAppId === app),
    )
    .map((group) => group.engine);
};

export const makeProviderStoragePlacement = (input: {
  readonly ctx: ProviderErrorContext;
  readonly podmanStorage?: PodmanStorageIdentity;
  readonly engineIdentity?: EngineIdentity;
}) => {
  const source = input.podmanStorage;
  if (source === undefined) return undefined;
  const { providerId } = input.ctx;
  const verifyClaims = (current: EngineIdentity, claims: readonly (EngineIdentity | undefined)[]) => {
    for (const recorded of claims) {
      if (recorded?.fingerprint !== current.fingerprint)
        return Effect.fail(storageIdentityRefusal(providerId, recorded, current));
    }
    return Effect.succeed(current);
  };
  const read = Effect.fnUntraced(function* (claims: readonly (EngineIdentity | undefined)[] = []) {
    const active = yield* PodmanStorageProof;
    // Hooks can select another client for the same provider. The fingerprint, not the client, holds the proof.
    const scopedIdentity = active.get(providerId);
    const current = yield* source.read();
    if (current === undefined)
      return yield* storageIdentityRefusal(providerId, claims[0] ?? scopedIdentity ?? input.engineIdentity);
    return yield* verifyClaims(current, [
      ...(input.engineIdentity === undefined ? [] : [input.engineIdentity]),
      ...(scopedIdentity === undefined ? [] : [scopedIdentity]),
      ...claims,
    ]);
  });
  const forApply = Effect.fnUntraced(function* (
    previous: AppPlanBase | undefined,
    groups: readonly InventoryGroup[],
    supplied: readonly AppPlanBase[],
  ) {
    const claims = [
      ...(previous === undefined ? [] : [appliedPlanRecord(previous).engineIdentity]),
      ...groups.map((group) => group.engine),
      ...supplied.flatMap((plan) => {
        const identity = appliedPlanRecord(plan).engineIdentity;
        return identity === undefined ? [] : [identity];
      }),
    ];
    const active = yield* PodmanStorageProof;
    return yield* claims.length > 0 || input.engineIdentity !== undefined || active.has(providerId)
      ? read(claims)
      : source.ensure();
  });
  const bind = <A, E, R>(identity: EngineIdentity, effect: Effect.Effect<A, E, R>) =>
    withTeardownStorage({ providerId, identity }, effect);
  const bindStream = <A, E, R>(identity: EngineIdentity, stream: Stream.Stream<A, E, R>) =>
    Stream.unwrap(
      bindProof({ providerId, identity }).pipe(
        Effect.map((proofs) => stream.pipe(Stream.provideService(PodmanStorageProof, proofs))),
      ),
    );
  const guardApi = (api: EngineHttpApi) =>
    guardWrites(
      api,
      Effect.flatMap(PodmanStorageProof, (proofs) =>
        proofs.has(providerId)
          ? read().pipe(Effect.as("single-dispatch" as const))
          : Effect.succeed("single-dispatch" as const),
      ),
    );
  return { read, forApply, bind, bindStream, guardApi };
};
