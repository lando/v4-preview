import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError, VolumeOperationError } from "@lando/sdk/errors";
import type { VolumeRemovalOutcome } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import type { ProviderError } from "@lando/sdk/services";
import { Effect } from "effect";
import { type VolumeReservationRuntime, requireAppVolume } from "./app-volume-reservation.ts";
import type { ProviderErrorContext } from "./engine-api.ts";
import {
  type VolumeHolder,
  isVolumeDeleteConflict,
  isVolumeInUse,
  listVolumeHolders,
  volumeInUseMessage,
  volumeInUseRemediation,
} from "./ephemeral-data-helpers.ts";
import type { HelperReclaimOptions } from "./helper-owner.ts";
import { redactDetails, redactorFor, withApiReason } from "./redact.ts";
import { type StaleHelperRequester, removeAllStaleVolumeHolders } from "./stale-data-helpers.ts";

export type ExactVolumeRemoval =
  | { readonly outcome: "removed" }
  | { readonly outcome: "absent" }
  | { readonly outcome: "changed" }
  | {
      readonly outcome: "in-use";
      readonly holders: ReadonlyArray<VolumeHolder>;
      readonly response: { readonly status: number; readonly body: unknown };
    };

export type VolumeRemovalRequest = (
  input: Parameters<StaleHelperRequester>[0],
) => Effect.Effect<{ readonly status: number; readonly body: string }, ProviderError>;

export type VolumeRemovalRuntime = {
  readonly reservation?: VolumeReservationRuntime;
  readonly request: VolumeRemovalRequest;
  readonly providerId: string;
  readonly redactor: Redactor;
  readonly helperReclaim?: HelperReclaimOptions;
};

export type VolumeRemovalTarget = {
  readonly name: string;
  /** Fresh proof of the expected generation and ownership. */
  readonly recheck: Effect.Effect<"absent" | "matches" | "differs", ProviderError>;
  /** false for shared caches: holders are never reclaimed. */
  readonly reclaimStaleHolders: boolean;
};

export const teardownVolumeFailure = (ctx: ProviderErrorContext, message: string, details?: unknown) =>
  new ProviderUnavailableError({
    providerId: ctx.providerId,
    operation: "bringDown.volume",
    message: withApiReason(message, details, redactorFor(ctx)),
    remediation: ctx.remediation,
    ...(details === undefined ? {} : { details: redactDetails(details, redactorFor(ctx)) }),
  });

interface VolumeRemovalHttpFailure {
  readonly name: string;
  readonly status: number;
  readonly body: string;
}

/** The response carried by a `removeExactVolume` failure for a final engine status. */
const volumeRemovalHttpFailureOf = (error: ProviderError): VolumeRemovalHttpFailure | undefined => {
  if (!(error instanceof ProviderUnavailableError)) return undefined;
  const details = error.details;
  if (typeof details !== "object" || details === null) return undefined;
  if (!("name" in details) || !("status" in details) || !("body" in details)) return undefined;
  const { name, status, body } = details;
  if (typeof name !== "string" || typeof status !== "number" || typeof body !== "string") return undefined;
  return { name, status, body };
};

export const teardownRemovalError = (ctx: ProviderErrorContext, error: ProviderError) => {
  const http = volumeRemovalHttpFailureOf(error);
  if (http === undefined) return error;
  if (isVolumeInUse(http))
    return new ProviderUnavailableError({
      providerId: ctx.providerId,
      operation: "bringDown.volume",
      message: error.message,
      remediation: error.remediation,
      details: redactDetails(http, redactorFor(ctx)),
    });
  return teardownVolumeFailure(ctx, `Could not remove volume ${http.name} (HTTP ${http.status}).`, {
    name: http.name,
    body: http.body,
  });
};

const neutralRemovalRemediation =
  "Run `lando doctor` to inspect the container runtime, then run the same command again.";

const volumeRemovalFailure = (
  runtime: VolumeRemovalRuntime,
  name: string,
  response: { readonly status: number; readonly body: string },
  holders: ReadonlyArray<VolumeHolder>,
) => {
  const { redactor } = runtime;
  const base = `Could not remove volume ${name} (HTTP ${response.status}).`;
  const inUse = isVolumeInUse(response);
  return new ProviderUnavailableError({
    providerId: runtime.providerId,
    operation: "removeVolume",
    message: inUse
      ? volumeInUseMessage(base, holders, response, redactor)
      : withApiReason(base, response, redactor),
    remediation: inUse ? volumeInUseRemediation(redactor) : neutralRemovalRemediation,
    details: redactDetails({ name, status: response.status, body: response.body }, redactor),
  });
};

/** Delete a named volume generation only after a fresh proof, reclaiming stale Lando helpers when allowed. */
export const removeExactVolume = Effect.fnUntraced(function* (
  runtime: VolumeRemovalRuntime,
  target: VolumeRemovalTarget,
): Effect.fn.Return<ExactVolumeRemoval, ProviderError> {
  const { name } = target;
  yield* requireAppVolume(runtime.reservation ?? { ...runtime, api: runtime }, "removeVolume", name);
  const initial = yield* target.recheck;
  if (initial === "absent") return { outcome: "absent" } as const;
  if (initial === "differs") return { outcome: "changed" } as const;
  const remove = () => runtime.request({ method: "DELETE", path: `/volumes/${encodeURIComponent(name)}` });
  let response = yield* remove();
  if (response.status === 200 || response.status === 204) return { outcome: "removed" } as const;
  if (response.status === 404) return { outcome: "absent" } as const;
  if (isVolumeInUse(response) && target.reclaimStaleHolders) {
    const holders = yield* listVolumeHolders(runtime.request, name, runtime.providerId);
    const reclaimed = yield* removeAllStaleVolumeHolders(runtime.request, {
      providerId: runtime.providerId,
      holders,
      redactor: runtime.redactor,
      ...(runtime.helperReclaim === undefined ? {} : { helperReclaim: runtime.helperReclaim }),
    });
    if (reclaimed) {
      const after = yield* target.recheck;
      if (after === "absent") return { outcome: "absent" } as const;
      if (after === "differs") return { outcome: "changed" } as const;
      response = yield* remove();
      if (response.status === 200 || response.status === 204) return { outcome: "removed" } as const;
      if (response.status === 404) return { outcome: "absent" } as const;
    }
  }
  if (isVolumeDeleteConflict(response)) {
    const holders = yield* listVolumeHolders(runtime.request, name, runtime.providerId);
    return {
      outcome: "in-use",
      holders,
      response: { status: response.status, body: response.body },
    } as const;
  }
  const holders = isVolumeInUse(response)
    ? yield* listVolumeHolders(runtime.request, name, runtime.providerId)
    : [];
  return yield* Effect.fail(volumeRemovalFailure(runtime, name, response, holders));
});

/** Provider-facing outcome of an exact removal. Keep raw engine responses inside the runtime. */
export const removeProviderVolume = (runtime: VolumeRemovalRuntime, target: VolumeRemovalTarget) => {
  const { redactor } = runtime;
  return removeExactVolume(runtime, target).pipe(
    mapFailures((error): ProviderError => {
      const http = volumeRemovalHttpFailureOf(error);
      if (http === undefined) return error;
      return new VolumeOperationError({
        providerId: redactor.redactString(runtime.providerId),
        operation: "removeVolume",
        store: redactor.redactString(target.name),
        message: redactor.redactString(error.message),
        remediation: redactor.redactString(error.remediation),
        details: redactDetails(http, redactor),
      });
    }),
    Effect.map(
      (outcome): VolumeRemovalOutcome =>
        outcome.outcome === "in-use"
          ? {
              outcome: "in-use",
              holders: outcome.holders.map(({ id, name, helper }) => ({
                id: redactor.redactString(id),
                name: redactor.redactString(name),
                ...(helper === true ? { helper: true as const } : {}),
              })),
            }
          : outcome,
    ),
  );
};
