/**
 * Lando-owned locations for generated service leaf certificates and for the
 * copy of the local root an owner's services trust.
 *
 * The planner records these paths as bind sources, apply copies issued
 * material into them, and destroy removes the owner's directory. Keying by the
 * app owner (not the app name) keeps two apps that share a name apart and keeps
 * the files stable across a rename.
 */
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { makeLandoPaths } from "@lando/paths";
import { orDieWithRole } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { commandWarningEvent } from "@lando/sdk/events";
import { EventService, PathsService } from "@lando/sdk/services";
import { DateTime, Effect, Option } from "effect";

export const serviceCertificatesOwnerDir = (certsDir: string, ownerKey: string): string =>
  join(certsDir, "services", ownerKey);

export interface ServiceCertificatePaths {
  readonly certPath: string;
  readonly keyPath: string;
}

/**
 * The file stem is a lowercased, sanitised service name for recognition plus a digest of the exact
 * name. Hosts with case-insensitive filesystems (Windows, macOS) would otherwise fold `web` and
 * `WEB` onto one file, and the suffix keeps every stem off Windows reserved device names (`aux`).
 * The readable prefix is bounded at 32 characters and the digest is the first 32 hex digits
 * (128 bits) of the name's SHA-256: distinct names share a leaf only at a 2^64 collision bound,
 * while the 65-character stem keeps the path plus the state-store atomic temp suffix within
 * Windows' legacy path limit.
 */
export const serviceCertificatePaths = (
  certsDir: string,
  ownerKey: string,
  serviceName: string,
): ServiceCertificatePaths => {
  const dir = serviceCertificatesOwnerDir(certsDir, ownerKey);
  const readable = serviceName
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]/g, "-")
    .slice(0, 32);
  const stem = `${readable}-${sha256Hex(serviceName).slice(0, 32)}`;
  return { certPath: join(dir, `${stem}.crt`), keyPath: join(dir, `${stem}.key`) };
};

/** The owner's copy of the local root that its services bind; no service name can produce this stem. */
export const localCaCertificatePath = (certsDir: string, ownerKey: string): string =>
  join(serviceCertificatesOwnerDir(certsDir, ownerKey), "lando-local-ca.pem");

/**
 * The owner's file of the local root followed by a set of injected CAs, beside the root copy and
 * keyed by the CAs' digests; the `+` keeps it off every service stem.
 */
export const localCaBundlePath = (localCaPath: string, injectedDigests: ReadonlyArray<string>): string =>
  join(
    dirname(localCaPath),
    `lando-local-ca+${sha256Hex([...injectedDigests].sort().join("\n")).slice(0, 16)}.pem`,
  );

export const resolveCertsDir = Effect.fnUntraced(function* () {
  const paths = yield* Effect.serviceOption(PathsService);
  return Option.isSome(paths) ? paths.value.certsDir : makeLandoPaths().certsDir;
});

/**
 * Remove one owner's generated leaf material after its teardown succeeded.
 * A failure leaves private key material behind, so it is reported, not hidden.
 */
export const removeServiceCertificates = Effect.fn("ServiceCertificates.remove")(function* (
  ownerKey: string,
) {
  const dir = serviceCertificatesOwnerDir(yield* resolveCertsDir(), ownerKey);
  const removed = yield* Effect.tryPromise(() => rm(dir, { recursive: true, force: true })).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );
  if (removed) return;
  const events = yield* EventService;
  yield* events
    .publish(
      commandWarningEvent(
        {
          code: "LANDO_SERVICE_CERTIFICATES_NOT_REMOVED",
          message: `Unable to remove generated service certificates at ${dir}.`,
          remediation: "Remove that directory manually.",
          context: { path: dir },
        },
        DateTime.nowUnsafe(),
      ),
    )
    .pipe(orDieWithRole("cleanup"));
});
