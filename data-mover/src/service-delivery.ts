import { mapFailures } from "@lando/sdk/command-result";
import type { DataEndpointUnsupportedError, DataTransferError } from "@lando/sdk/errors";
import { AbsolutePath, type DataEndpoint, type DataTransferSpec } from "@lando/sdk/schema";
import type {
  DataMoverError,
  PreparedServiceTransfer,
  RuntimeProviderShape,
  ServiceTransferInput,
  ServiceTransferTarget,
} from "@lando/sdk/services";
import { VerifiedStreamError } from "@lando/sdk/verified-stream";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect, type Scope, Stream } from "effect";
import { providerFailure } from "./provider-failure.ts";
import { checkedServiceCommand } from "./service-command-redaction.ts";
import { singleDelivery } from "./single-delivery.ts";
import { type SealedStage, openSealedStage, requireSealedPath, sealStage } from "./staged-file.ts";
import { stageVerifiedStream } from "./staged-stream.ts";
import { failUnsupported, mapVerifiedError } from "./transfer-errors.ts";
import {
  type DataMoverEvents,
  publishTransferred,
  serviceSelector,
  withTransferEvents,
} from "./transfer-events.ts";

export const providerCommandSpec = (
  command: string | ReadonlyArray<string>,
  env: Readonly<Record<string, string>> | undefined,
): { readonly command: ReadonlyArray<string>; readonly env?: Readonly<Record<string, string>> } => ({
  command: typeof command === "string" ? ["sh", "-c", command] : command,
  ...(env === undefined ? {} : { env }),
});

/** Refuses a destination the provider cannot deliver to, before any payload byte is read. */
export const requireServiceDelivery = (
  provider: RuntimeProviderShape,
  from: DataEndpoint,
  target: ServiceTransferTarget,
): Effect.Effect<void, DataEndpointUnsupportedError> =>
  target._tag === "servicePath" && provider.capabilities.serviceFileCopy !== "native"
    ? failUnsupported(from, target, "native service file copy is unavailable")
    : Effect.void;

export const stageForService = <E, R>(input: {
  readonly transferStagingDir: string;
  readonly privateFileAccess: PrivateFileAccess;
  readonly body: Stream.Stream<Uint8Array, E, R>;
  readonly spec: DataTransferSpec & { readonly to: ServiceTransferTarget };
}) =>
  stageVerifiedStream({
    body: input.body,
    transferStagingDir: input.transferStagingDir,
    privateFileAccess: input.privateFileAccess,
    prefix: input.spec.to._tag === "serviceCmd" ? "command" : "service",
    ...(input.spec.expectedDigest === undefined ? {} : { expectedSha256: input.spec.expectedDigest }),
  }).pipe(
    mapFailures((error) =>
      error instanceof VerifiedStreamError ? mapVerifiedError(error, input.spec) : error,
    ),
    Effect.flatMap(sealStage),
  );

/**
 * The one path from a finished stage into a service. Nothing starts in the service unless the staged
 * file is still the one that was verified. A command reads the file that was checked; a native copy
 * can only be given its path, which is private to this user.
 */
export const deliverStagedToService = Effect.fnUntraced(function* (input: {
  readonly provider: RuntimeProviderShape;
  readonly target: ServiceTransferTarget;
  readonly staged: SealedStage;
  readonly overwrite: boolean | undefined;
}) {
  const { provider, target, staged } = input;
  const execTarget = serviceSelector(target);
  switch (target._tag) {
    case "servicePath":
      yield* requireSealedPath(staged);
      yield* provider
        .copyToService(execTarget, {
          sourcePath: AbsolutePath.make(staged.path),
          targetPath: target.path,
          ...(input.overwrite === undefined ? {} : { overwrite: input.overwrite }),
        })
        .pipe(mapFailures((cause): DataTransferError => providerFailure("copyToService", cause)));
      break;
    case "serviceCmd":
      yield* Effect.scoped(
        Effect.gen(function* () {
          const stdinStream = yield* Stream.toAsyncIterableEffect(yield* openSealedStage(staged));
          yield* checkedServiceCommand(
            provider.execStream(execTarget, {
              ...providerCommandSpec(target.command, target.env),
              stdinStream,
            }),
            target,
          );
        }),
      );
      break;
    default:
      return target satisfies never;
  }
  return {
    accelerated: true,
    sizeBytes: staged.verified.sizeBytes,
    digest: staged.verified.sha256,
  };
});

/**
 * Stages one service payload now and hands back the only way to deliver it. The stage belongs to
 * the caller's scope: delivery works once, before that scope closes, and only while the staged file
 * is still the one whose digest was recorded as it was written. The source is never read again.
 */
export const prepareServiceTransfer = Effect.fn("DataMover.prepareServiceTransfer")(function* <E, R>(
  context: {
    readonly selectedProvider: Effect.Effect<RuntimeProviderShape, DataTransferError>;
    readonly events: DataMoverEvents;
    readonly transferStagingDir: string;
    readonly privateFileAccess: PrivateFileAccess;
  },
  input: ServiceTransferInput<E, R>,
): Effect.fn.Return<PreparedServiceTransfer, E | DataMoverError, Scope.Scope | R> {
  const { from, to, overwrite } = input;
  const provider = yield* context.selectedProvider;
  yield* requireServiceDelivery(provider, from, to);
  const staged = yield* stageForService({
    transferStagingDir: context.transferStagingDir,
    privateFileAccess: context.privateFileAccess,
    body: input.body,
    spec: { from, to },
  });
  const deliver = yield* singleDelivery(
    deliverStagedToService({ provider, target: to, staged, overwrite }).pipe(
      Effect.tap((result) => publishTransferred(context.events, input, result)),
    ),
  );
  return {
    sizeBytes: staged.verified.sizeBytes,
    digest: staged.verified.sha256,
    deliver: withTransferEvents(context.events, input, deliver).pipe(
      Effect.scoped,
      Effect.withSpan("DataMover.deliverServiceTransfer"),
    ),
  };
});
