import { readFile } from "node:fs/promises";
import { ProviderUnavailableError, isErrnoCode } from "@lando/sdk/errors";
import { MessageInfoEvent, commandWarningEvent } from "@lando/sdk/events";
import type { LandoCommandWarning } from "@lando/sdk/schema";
import type { ProgressEmitter } from "@lando/sdk/task-progress";
import { DateTime, Effect, Result, Schema } from "effect";

export const RecordedMachineOwnership = Schema.Union([
  Schema.Struct({
    name: Schema.Literal("lando"),
    createdByLando: Schema.Literal(false),
    createdAt: Schema.optionalKey(Schema.Never),
  }),
  // Without `createdAt` the record cannot identify the machine generation, so setup
  // never trusts it and uninstall reports the machine as ambiguous.
  Schema.Struct({
    name: Schema.Literal("lando"),
    createdByLando: Schema.Literal(true),
    createdAt: Schema.optionalKey(Schema.NonEmptyString),
  }),
]);
export type RecordedMachineOwnership = typeof RecordedMachineOwnership.Type;

const SetupMachineOwnership = Schema.Struct({ machine: RecordedMachineOwnership });

type PriorOwnership = RecordedMachineOwnership | { readonly unverifiedPath: string } | undefined;

export const providerStatePath = (stateDir: string): string =>
  `${stateDir.replace(/\/+$/u, "")}/provider-lando/setup-state.json`;

/** The saved setup state: undefined when there is none, null when it is not JSON. */
export const readSetupState = Effect.fnUntraced(function* (
  stateDir: string,
): Effect.fn.Return<unknown, ProviderUnavailableError> {
  const raw = yield* Effect.tryPromise({
    try: () => readFile(providerStatePath(stateDir), "utf8"),
    catch: (cause) =>
      new ProviderUnavailableError({
        providerId: "lando",
        operation: "setup",
        message: "Unable to read the existing provider-lando setup state.",
        remediation: `Check permissions for ${providerStatePath(stateDir)} and rerun \`lando setup\`.`,
        cause,
      }),
  }).pipe(
    Effect.catchIf(
      (cause) => isErrnoCode(cause.cause, "ENOENT"),
      () => Effect.succeed(undefined),
    ),
  );
  if (raw === undefined) return undefined;

  try {
    return JSON.parse(raw);
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) return yield* Effect.die(cause);
    return null;
  }
});

export const readExistingMachineOwnership = Effect.fnUntraced(function* (
  stateDir: string,
): Effect.fn.Return<PriorOwnership, ProviderUnavailableError> {
  const state = yield* readSetupState(stateDir);
  if (state === undefined) return undefined;
  const decoded = Schema.decodeUnknownResult(SetupMachineOwnership)(state);
  return Result.isSuccess(decoded)
    ? decoded.success.machine
    : { unverifiedPath: providerStatePath(stateDir) };
});

/** When the machine Lando recorded as its own was created, or undefined when it has none. */
export const recordedMachineCreatedAt = Effect.fnUntraced(function* (
  stateDir: string,
): Effect.fn.Return<string | undefined, ProviderUnavailableError> {
  const ownership = yield* readExistingMachineOwnership(stateDir);
  return ownership !== undefined && "createdByLando" in ownership && ownership.createdByLando
    ? ownership.createdAt
    : undefined;
});

export const reportUnverifiedOwnership = (
  events: ProgressEmitter | undefined,
  path: string,
  missing: boolean,
) => {
  if (events === undefined) return Effect.void;
  const timestamp = DateTime.nowUnsafe();
  return events
    .publish(
      missing
        ? MessageInfoEvent.make({ body: `Ignoring unusable machine ownership state at ${path}.`, timestamp })
        : commandWarningEvent(
            {
              code: "LANDO_MACHINE_OWNERSHIP_UNVERIFIED",
              message: `Lando could not verify ownership of the existing machine from ${path} and will not claim it.`,
              remediation: "Do not remove the machine on the assumption that Lando created it.",
              context: { path, machine: "lando" },
            } satisfies LandoCommandWarning,
            timestamp,
          ),
    )
    .pipe(Effect.ignore);
};
