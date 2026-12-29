import { engineIdentityFor } from "@lando/sdk/engine-placement";
import { type ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import type { EngineIdentity } from "@lando/sdk/schema";
import { Effect, Option, Schema } from "effect";
import type { EngineHttpApi, ProviderErrorContext } from "../engine-api.ts";

// Shared by every installation using this store. It deliberately carries no app/data-root labels.
const MARKER_NAME = "lando-storage-identity-v1";
const VERSION_LABEL = "dev.lando.storage-identity-version";
const UUID_LABEL = "dev.lando.storage-identity";
const Marker = Schema.Struct({
  Name: Schema.Literal(MARKER_NAME),
  Driver: Schema.Literal("local"),
  Options: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
  Labels: Schema.Record(Schema.String, Schema.String),
});

/**
 * Exact metadata-only observation and explicit initialization of a Podman store marker. Neither
 * operation pulls an image, mounts the volume or launches a runtime. Missing evidence never falls
 * back to the hostname/path fingerprint. A cloned database can clone this marker too; it is a
 * continuity token, not an attestation against copying by an engine administrator.
 */
export const makePodmanStorageIdentity = (
  api: EngineHttpApi,
  endpoint: string,
  ctx: ProviderErrorContext,
) => {
  const failure = (detail: string) =>
    new ProviderUnavailableError({
      providerId: ctx.providerId,
      operation: "storage-identity",
      message: `Podman storage identity could not be verified: ${detail}`,
      remediation:
        "Restore the original engine connection and retry. Keep recorded resources and approvals until their storage identity can be verified.",
    });
  const request = (method: "GET" | "POST", path: `/volumes/${string}`, body?: unknown) =>
    api.request === undefined
      ? Effect.fail(failure("metadata transport is unavailable."))
      : api.request({ method, path, ...(body === undefined ? {} : { body }) });
  const read = Effect.fn("PodmanStorageIdentity.read")(function* (): Effect.fn.Return<
    EngineIdentity | undefined,
    ProviderUnavailableError | ProviderInternalError
  > {
    const response = yield* request("GET", `/volumes/${MARKER_NAME}`);
    if (response.status === 404) return undefined;
    if (response.status !== 200)
      return yield* Effect.fail(failure(`metadata lookup returned HTTP ${response.status}.`));
    const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(Marker))(response.body);
    if (Option.isNone(decoded))
      return yield* Effect.fail(failure("the reserved marker has invalid metadata."));
    const marker = decoded.value;
    const uuid = marker.Labels[UUID_LABEL];
    if (
      marker.Labels[VERSION_LABEL] !== "1" ||
      uuid === undefined ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(uuid) ||
      Object.keys(marker.Options ?? {}).length !== 0
    ) {
      return yield* Effect.fail(
        failure("the reserved marker has an unsupported version, UUID or driver options."),
      );
    }
    const identity = engineIdentityFor(["podman-storage-v1", uuid], endpoint);
    return { ...identity, fingerprint: `podman-storage-v1:${identity.fingerprint}` };
  });
  const ensure = Effect.fn("PodmanStorageIdentity.ensure")(function* () {
    const existing = yield* read();
    if (existing !== undefined) return existing;
    const created = yield* request("POST", "/volumes/create", {
      Name: MARKER_NAME,
      Driver: "local",
      Labels: { [VERSION_LABEL]: "1", [UUID_LABEL]: crypto.randomUUID() },
    });
    // Libpod may return a conflict, whereas compat may return 201 for an existing volume.
    // Always inspect the stored winner. Never publish the UUID we merely proposed.
    if (created.status !== 201 && created.status !== 409) {
      return yield* Effect.fail(failure(`marker creation returned HTTP ${created.status}.`));
    }
    const observed = yield* read();
    return observed === undefined
      ? yield* Effect.fail(failure("the marker disappeared during initialization."))
      : observed;
  });
  return { read, ensure };
};
