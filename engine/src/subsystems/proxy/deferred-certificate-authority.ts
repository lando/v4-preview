import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { CaError } from "@lando/sdk/errors";
import { CertificateAuthority } from "@lando/sdk/services";
import { Effect, Layer } from "effect";

import { CertificateAuthorityResolver } from "../../plugins/certificate-authority-resolver.ts";

const resolutionError = (cause: unknown): CaError =>
  new CaError({
    message: "Unable to resolve the active certificate authority.",
    caId: "unresolved",
    remediation:
      causeRemediation(cause) ??
      "Install a certificate-authority plugin with `lando setup` and select it as the active CA, then re-run.",
    cause,
  });

export const layer = Layer.effect(
  CertificateAuthority,
  Effect.gen(function* () {
    const resolver = yield* CertificateAuthorityResolver;
    const resolve = yield* Effect.cached(resolver.resolve.pipe(mapFailures(resolutionError)));
    // Selection is pure, so the wrapper reports the authority it will load
    // instead of a placeholder that no planned `caId` can match.
    return CertificateAuthority.of({
      id: resolver.selectedId ?? "unresolved",
      planHostChanges: Effect.flatMap(
        resolve,
        (authority) => authority.planHostChanges ?? Effect.succeed([]),
      ),
      setup: (options) => Effect.flatMap(resolve, (authority) => authority.setup(options)),
      root: Effect.flatMap(resolve, (authority) => authority.root),
      trustStores: Effect.flatMap(resolve, (authority) => authority.trustStores),
      refreshTrust: Effect.flatMap(resolve, (authority) => authority.refreshTrust ?? Effect.succeed([])),
      issueCert: (spec) => Effect.flatMap(resolve, (authority) => authority.issueCert(spec)),
    });
  }),
);
