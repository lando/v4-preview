import { engineIdentityFor } from "@lando/sdk/engine-placement";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { type EngineIdentity, LANDO_DATA_ROOT_LABEL } from "@lando/sdk/schema";
import type { ProviderError } from "@lando/sdk/services";
import { Effect, Option, Schema } from "effect";
import type { EngineHttpRequest, EngineHttpResponse, ProviderErrorContext } from "../engine-api.ts";
import { APP_LABEL, VOLUME_OWNER_LABEL, VOLUME_SELECTOR_LABEL } from "../labels.ts";

// Shared by every installation using this store. It deliberately carries no app/data-root labels.
export const PODMAN_STORAGE_IDENTITY_VOLUME = "lando-storage-identity-v1";
const VERSION_LABEL = "dev.lando.storage-identity-version";
const UUID_LABEL = "dev.lando.storage-identity";
const Marker = Schema.Struct({
  Name: Schema.Literal(PODMAN_STORAGE_IDENTITY_VOLUME),
  Driver: Schema.Literal("local"),
  Options: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
  Labels: Schema.Record(Schema.String, Schema.String),
});

/**
 * Exact metadata-only observation and explicit initialization of a Podman store marker. Neither
 * operation pulls an image, mounts the volume or launches a runtime. Missing evidence never falls
 * back to the hostname/path fingerprint. A cloned database can clone this marker too; it is a
 * continuity token, not an attestation against copying by an engine administrator.
 */
export const makePodmanStorageIdentity = <E extends ProviderError>(
  api: {
    readonly request?: (
      request: Pick<EngineHttpRequest, "method" | "path" | "body">,
    ) => Effect.Effect<EngineHttpResponse, E>;
  },
  endpoint: string,
  ctx: Pick<ProviderErrorContext, "providerId">,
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
    ProviderUnavailableError | E
  > {
    const response = yield* request("GET", `/volumes/${PODMAN_STORAGE_IDENTITY_VOLUME}`);
    if (response.status === 404) return undefined;
    if (response.status !== 200)
      return yield* Effect.fail(failure(`metadata lookup returned HTTP ${response.status}.`));
    const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(Marker))(response.body);
    if (Option.isNone(decoded))
      return yield* Effect.fail(failure("the reserved marker has invalid metadata."));
    const marker = decoded.value;
    if (
      [APP_LABEL, VOLUME_OWNER_LABEL, VOLUME_SELECTOR_LABEL, LANDO_DATA_ROOT_LABEL].some((key) =>
        Object.hasOwn(marker.Labels, key),
      )
    )
      return yield* Effect.fail(failure("the reserved marker carries app ownership labels."));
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
      Name: PODMAN_STORAGE_IDENTITY_VOLUME,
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
