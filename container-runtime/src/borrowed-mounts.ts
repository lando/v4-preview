import { mapFailures } from "@lando/sdk/command-result";
import { ProviderCapabilityError, ProviderUnavailableError } from "@lando/sdk/errors";
import { Effect, Schema } from "effect";
import { type VolumeReservationRuntime, requireBorrowableVolumeNames } from "./app-volume-reservation.ts";
import { tryParseJson } from "./engine-json.ts";

const BorrowedMountInspect = Schema.Struct({
  Mounts: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        Type: Schema.String,
        Name: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  HostConfig: Schema.Struct({
    Mounts: Schema.optionalKey(
      Schema.NullOr(
        Schema.Array(
          Schema.Struct({
            VolumeOptions: Schema.optionalKey(
              Schema.NullOr(Schema.Struct({ Subpath: Schema.optionalKey(Schema.String) })),
            ),
          }),
        ),
      ),
    ),
  }),
});

export const requireBorrowableMounts = Effect.fn("DataPlane.requireBorrowableMounts")(function* (
  runtime: VolumeReservationRuntime,
  body: string,
) {
  const { providerId } = runtime;
  const failure = () =>
    new ProviderUnavailableError({
      providerId,
      operation: "run.mountsFrom",
      message: "Cannot inspect borrowed container mounts.",
      remediation: "Check the source service container and retry with lando start.",
    });
  const parsed = yield* tryParseJson(body, failure);
  const record = yield* Schema.decodeUnknownEffect(BorrowedMountInspect)(parsed).pipe(mapFailures(failure));
  yield* requireBorrowableVolumeNames(runtime, "run.mountsFrom", { mounts: record.Mounts, missing: failure });
  if (record.HostConfig.Mounts?.some((mount) => (mount.VolumeOptions?.Subpath?.length ?? 0) > 0))
    return yield* Effect.fail(
      new ProviderCapabilityError({
        providerId,
        operation: "run.mountsFrom",
        capability: "volume-subpath",
        requiredValue: "Borrowed mounts preserving volume subpaths",
        actualValue: "VolumesFrom drops Subpath",
        message: "Cannot safely borrow a container mount with a volume subpath.",
        remediation: "The provider cannot preserve borrowed volume subpaths; the helper was not started.",
      }),
    );
});
