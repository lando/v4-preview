import type { EngineIdentity, PurgeProofFailure } from "@lando/sdk/schema";
import { Cause, Context, Effect, Ref, Result } from "effect";
import { type DataRootPurgeOptions, preflightDataRootPurge } from "./data-root-purge.ts";
import type { EngineApiClient, ProviderErrorContext } from "./engine-api.ts";
import { dockerEngineIdentity, isPodmanCompat } from "./engine-identity.ts";
import { makePodmanStorageIdentity } from "./podman/storage-identity.ts";
import { guardApprovedStorage } from "./provider-storage-placement.ts";

export type PurgeStorageConnection = {
  readonly api: EngineApiClient;
  readonly endpoint: string;
  readonly dialect: "docker" | "podman";
};

type StorageObservation =
  | { readonly identity: EngineIdentity; readonly failure?: never }
  | { readonly failure: PurgeProofFailure; readonly identity?: never };

export type PurgeStorageProof = {
  readonly read: Effect.Effect<StorageObservation>;
  readonly observed: StorageObservation;
};

const SweepProofFailure = Context.Reference<Ref.Ref<PurgeProofFailure | undefined> | undefined>(
  "@lando/container-runtime/purge-storage-proof/SweepProofFailure",
  { defaultValue: () => undefined },
);

export const preflightPurgeStorage = Effect.fnUntraced(function* (
  ctx: ProviderErrorContext,
  input: Omit<DataRootPurgeOptions, "endpoint">,
  { api, endpoint, dialect }: PurgeStorageConnection,
) {
  const provider = ctx.providerId;
  const identityFailure = (reason: PurgeProofFailure["reason"]): PurgeProofFailure => ({
    provider,
    probe: "identity",
    reason,
  });
  const read = Effect.gen(function* (): Effect.fn.Return<StorageObservation> {
    let markerFailure: PurgeProofFailure["reason"] = "request-failed";
    const send = api.request;
    const request: EngineApiClient["request"] =
      send === undefined
        ? undefined
        : (input) =>
            send(input).pipe(
              Effect.tap(({ status }) =>
                Effect.sync(() => {
                  markerFailure = status === 200 || status === 404 ? "unreadable" : "http-error";
                }),
              ),
            );
    const podman = makePodmanStorageIdentity(request === undefined ? {} : { request }, endpoint, ctx);
    const response = yield* (
      dialect === "podman"
        ? podman.read()
        : api.info.pipe(
            Effect.flatMap((info) =>
              isPodmanCompat(info) ? podman.read() : Effect.succeed(dockerEngineIdentity(info, endpoint)),
            ),
          )
    ).pipe(Effect.timeout("2 seconds"), Effect.result);
    if (Result.isFailure(response))
      return { failure: identityFailure(Cause.isTimeoutError(response.failure) ? "timeout" : markerFailure) };
    return response.success === undefined
      ? { failure: identityFailure("unreadable") }
      : { identity: response.success };
  });

  const observed = yield* read;
  const expected = observed.identity;
  const guarded =
    expected === undefined
      ? api
      : guardApprovedStorage(api, {
          providerId: provider,
          expected,
          read: Effect.gen(function* () {
            const checked = yield* read;
            if (checked.identity?.fingerprint !== expected.fingerprint) {
              const receipt = yield* SweepProofFailure;
              const failure = checked.failure ?? identityFailure("mismatch");
              if (receipt !== undefined) yield* Ref.update(receipt, (previous) => previous ?? failure);
            }
            return checked.identity;
          }),
        });
  const found = yield* preflightDataRootPurge(guarded, ctx, {
    ...input,
    endpoint,
    storage: { identity: expected },
  });

  const preflight =
    found.kind === "skipped"
      ? found
      : {
          ...found,
          // A sweep can attempt several writes; retain its first refusal without probing again.
          sweep: Effect.fnUntraced(function* () {
            const receipt = yield* Ref.make<PurgeProofFailure | undefined>(undefined);
            const result = yield* found.sweep().pipe(Effect.provideService(SweepProofFailure, receipt));
            const proofFailure = yield* Ref.get(receipt);
            return { ...result, ...(proofFailure === undefined ? {} : { proofFailure }) };
          }),
        };
  return { preflight, read, observed };
});
