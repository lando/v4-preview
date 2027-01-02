import { describe, expect, test } from "bun:test";
import { CaError, NoCertificateAuthorityError } from "@lando/sdk/errors";
import { CertificateAuthority } from "@lando/sdk/services";
import { TEST_CERTIFICATES, TestCertificateAuthority } from "@lando/sdk/test";
import { Cause, Context, Effect, Exit, Layer, Option, Redacted } from "effect";

import {
  CertificateAuthorityResolver,
  type CertificateAuthorityResolverShape,
} from "../../../src/plugins/certificate-authority-resolver.ts";
import * as DeferredCertificateAuthority from "../../../src/subsystems/proxy/deferred-certificate-authority.ts";

const buildAuthority = (resolver: CertificateAuthorityResolverShape) =>
  Effect.scoped(
    Effect.map(
      Layer.build(
        DeferredCertificateAuthority.layer.pipe(
          Layer.provide(Layer.succeed(CertificateAuthorityResolver, resolver)),
        ),
      ),
      (context) => Context.get(context, CertificateAuthority),
    ),
  );

describe("deferred proxy certificate authority", () => {
  test("does not resolve the active authority while its layer is built", async () => {
    // Given: a resolver whose acquisition is observable.
    let resolutions = 0;
    const resolver: CertificateAuthorityResolverShape = {
      resolve: Effect.sync(() => {
        resolutions += 1;
        return {
          id: "test-ca",
          setup: () => Effect.succeed({ trustStores: [] }),
          root: Effect.succeed({ certificate: TEST_CERTIFICATES.rootA, trusted: true }),
          trustStores: Effect.succeed([]),
          issueCert: () =>
            Effect.succeed({
              certificate: TEST_CERTIFICATES.service.certificate,
              privateKey: Redacted.make(TEST_CERTIFICATES.service.privateKey),
              root: { certificate: TEST_CERTIFICATES.rootA, trusted: true },
            }),
        };
      }),
    };

    // When: the generic deferred layer is built.
    await Effect.runPromise(buildAuthority(resolver));

    // Then: selection has not happened.
    expect(resolutions).toBe(0);
  });

  test("reports the selected authority's id without resolving it", async () => {
    // Given: selection chose an authority that has not been loaded.
    let resolutions = 0;
    const resolver: CertificateAuthorityResolverShape = {
      selectedId: "mkcert",
      resolve: Effect.suspend(() => {
        resolutions += 1;
        return Effect.die("the id must not need a resolved authority");
      }),
    };

    // When
    const authority = await Effect.runPromise(buildAuthority(resolver));

    // Then: the id is the planned authority's, and nothing was loaded.
    expect(authority.id).toBe("mkcert");
    expect(resolutions).toBe(0);
  });

  test("resolves once on first operation and delegates subsequent operations", async () => {
    // Given: a resolver with a reusable active authority.
    let resolutions = 0;
    const resolver: CertificateAuthorityResolverShape = {
      resolve: Effect.sync(() => {
        resolutions += 1;
        return {
          id: "test-ca",
          setup: () => Effect.succeed({ trustStores: [] }),
          root: Effect.succeed({ certificate: TEST_CERTIFICATES.rootA, trusted: true }),
          trustStores: Effect.succeed([]),
          issueCert: () =>
            Effect.succeed({
              certificate: TEST_CERTIFICATES.service.certificate,
              privateKey: Redacted.make(TEST_CERTIFICATES.service.privateKey),
              root: { certificate: TEST_CERTIFICATES.rootA, trusted: true },
            }),
        };
      }),
    };
    const authority = await Effect.runPromise(buildAuthority(resolver));

    // When: setup, root, and issuance are invoked.
    await Effect.runPromise(authority.setup({ force: false }));
    await Effect.runPromise(authority.root);
    await Effect.runPromise(authority.issueCert({ cn: "demo.test", sans: ["demo.test"] }));

    // Then: the resolver is lazy and cached.
    expect(resolutions).toBe(1);
  });

  test("reads fresh trust state on every refresh through the deferred authority", async () => {
    let pendingRepair = true;
    const authority = await Effect.runPromise(
      buildAuthority({
        resolve: Effect.succeed({
          ...TestCertificateAuthority,
          refreshTrust: Effect.sync(() => {
            const changed = pendingRepair;
            pendingRepair = false;
            return [{ id: "nss", name: "Firefox", changed, state: "trusted" as const }];
          }),
        }),
      }),
    );

    const refresh = authority.refreshTrust ?? Effect.succeed([]);
    const first = await Effect.runPromise(refresh);
    const second = await Effect.runPromise(refresh);

    expect(first.map(({ changed }) => changed)).toEqual([true]);
    expect(second.map(({ changed }) => changed)).toEqual([false]);
  });

  test("folds resolver remediation into CaError and preserves the tagged cause", async () => {
    // Given: active-CA selection fails with remediation.
    const selectionFailure = new NoCertificateAuthorityError({
      message: "No certificate authority is available.",
      candidates: [],
      remediation: "Enable the mkcert plugin.",
    });
    const authority = await Effect.runPromise(buildAuthority({ resolve: Effect.fail(selectionFailure) }));

    // When: the deferred authority is first used.
    const exit = await Effect.runPromiseExit(authority.setup({ force: false }));

    // Then: callers receive CaError with actionable text and the original tagged error.
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(Option.isSome(failure) && failure.value instanceof CaError).toBe(true);
      if (Option.isSome(failure) && failure.value instanceof CaError) {
        expect(failure.value.remediation).toBe(selectionFailure.remediation);
        expect(failure.value.cause).toBe(selectionFailure);
      }
    }
  });
});
