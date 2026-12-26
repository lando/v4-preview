/**
 * HTTP-client-private network-trust seam.
 *
 * The proxy/CA application logic (`shouldBypassProxy`, `fetchInitForNetwork`)
 * and the resolved-trust shape (`ResolvedNetworkTrust`) are now the canonical
 * pure `@lando/sdk/network-trust` module, consumed by both the HTTP client and
 * `lando setup` preflight. This module re-exports them for core-internal
 * callers and owns PEM-loading, service-inject resolution, and ambient
 * `NetworkTrust` context seams.
 *
 * Trust is carried as an already-resolved, already-loaded object on the
 * `NetworkTrust` reference. A caller that has computed trust (e.g. `lando setup`'s
 * network preflight) provides it around its egress effect; the HTTP client
 * reads it from the requesting fiber and applies Bun `fetch` `proxy`/`tls.ca`
 * options. When the reference is unset the client self-resolves from config/env or
 * stays a bare request except for the SDK's unconditional lexical loopback bypass.
 *
 * The tag is intentionally NOT published from `@lando/sdk` and NOT re-exported
 * from `core/src/services/index.ts`: it is the in-process injection mechanism,
 * not a public contract.
 */
import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import tls from "node:tls";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";

import { HttpTrustError } from "@lando/sdk/errors";
import {
  NetworkTrustResolutionError,
  type ResolvedNetworkTrust,
  resolveNetworkTrustPlan,
} from "@lando/sdk/network-trust";
import type { ServiceInheritDefaults } from "@lando/sdk/schema";
import { ConfigService } from "@lando/sdk/services";
import { Context, Effect, Option, Predicate, Schema } from "effect";

export type { IpAddressClass, ResolvedNetworkTrust } from "@lando/sdk/network-trust";
export {
  classifyIpLiteral,
  fetchInitForNetwork,
  isLexicalLoopbackHost,
  shouldBypassProxy,
} from "@lando/sdk/network-trust";
export { NetworkTrustResolutionError, resolveNetworkTrustPlan };

export class CaPemLoadError extends Schema.TaggedError<CaPemLoadError>()("CaPemLoadError", {
  message: Schema.String,
  path: Schema.String,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  cause: Schema.optionalKey(Schema.Unknown),
}) {}

export interface LoadedCaPem {
  readonly path: string;
  readonly pem: string;
  readonly digest: string;
}

const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/gu;

/** True when the text holds at least one PEM certificate and every certificate block parses. */
const containsCertificate = (pem: string): boolean => {
  const blocks = pem.match(PEM_CERTIFICATE) ?? [];
  return (
    blocks.length > 0 &&
    blocks.every((block) => {
      try {
        new X509Certificate(block);
        return true;
      } catch {
        return false;
      }
    })
  );
};

export const loadCaPems = (
  paths: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<LoadedCaPem>, CaPemLoadError> =>
  Effect.all(
    paths.map((path) =>
      Effect.tryPromise({
        try: () => readFile(path, "utf-8"),
        catch: (cause) =>
          new CaPemLoadError({
            message: `CA certificate could not be read: ${path}`,
            path,
            remediation:
              "Point tls.ca.certs or LANDO_TLS_CA_CERTS at readable host CA files, or fix the services.<name>.tls.ca.certs path in the Landofile.",
            cause,
          }),
      }).pipe(
        Effect.flatMap((pem) =>
          containsCertificate(pem)
            ? Effect.succeed({ path, pem, digest: sha256Hex(pem) })
            : Effect.fail(
                new CaPemLoadError({
                  message: `CA certificate file does not contain a valid PEM certificate: ${path}`,
                  path,
                  remediation:
                    "Point tls.ca.certs or LANDO_TLS_CA_CERTS at PEM files with at least one -----BEGIN CERTIFICATE----- block (convert DER with `openssl x509 -inform der -in <file> -out <file>.pem`), or fix the services.<name>.tls.ca.certs path in the Landofile.",
                }),
              ),
        ),
      ),
    ),
    { concurrency: "unbounded" },
  );

/** Whether a service gets the global CAs and proxy. The first of `layers` that says so wins. */
export const resolveServiceInherit = (...layers: ReadonlyArray<ServiceInheritDefaults | undefined>) => ({
  tlsCa: layers.map((layer) => layer?.tls?.ca?.inherit).find(Predicate.isBoolean) ?? true,
  outboundProxy: layers.map((layer) => layer?.outboundProxy?.inherit).find(Predicate.isBoolean) ?? false,
});

/**
 * Supplies the host default CA roots (PEM strings) that `fetchInitForNetwork`
 * merges in when `tls.ca.trustHost` is enabled. Injected so the pure SDK
 * resolver never reads `node:tls`, and so tests can pass deterministic roots.
 */
export type SystemCaProvider = () => ReadonlyArray<string>;

/**
 * Whether Bun's default CA store leaves out roots this computer trusts. It never reads the macOS
 * Keychain or the Windows certificate store. On Linux it reads OpenSSL's certificate paths, which
 * hold exactly what the distribution trusts; its "system" list can add CAs that were turned off.
 */
export const defaultStoreOmitsHostRoots = (platform: string = process.platform): boolean =>
  platform === "darwin" || platform === "win32";

export const readHostCaPems = (
  platform: string = process.platform,
  read: (store: "default" | "system") => ReadonlyArray<string> = tls.getCACertificates,
): ReadonlyArray<string> =>
  defaultStoreOmitsHostRoots(platform)
    ? [...new Set([...read("default"), ...read("system")])]
    : read("default");

/** The roots this computer trusts, read once per process. */
export const defaultSystemCaPems: SystemCaProvider = (() => {
  let cached: ReadonlyArray<string> | undefined;
  return () => {
    cached ??= readHostCaPems();
    return cached;
  };
})();

/** Passes the host's roots as explicit TLS CAs where Bun's default store leaves some out. */
export const withHostTrust = (
  trust: ResolvedNetworkTrust | undefined,
  hostCaPems: ReadonlyArray<string>,
  platform: string = process.platform,
): ResolvedNetworkTrust | undefined => {
  if (!defaultStoreOmitsHostRoots(platform) || trust?.trustHost === false || hostCaPems.length === 0)
    return trust;
  return {
    proxy: trust?.proxy ?? { noProxy: [] },
    caPems: [...hostCaPems, ...(trust?.caPems ?? [])],
    trustHost: false,
    ...(trust?.redirects === undefined ? {} : { redirects: trust.redirects }),
  };
};

/**
 * Resolve outbound network trust for a request fiber or host-side transport.
 *
 * Precedence is fixed: an already-injected {@link ResolvedNetworkTrust} wins;
 * otherwise load the plan from `ConfigService` in `context` (plus `env`) and
 * read CA PEMs. Missing config yields `undefined` (bare request / no projection),
 * not "trust nothing".
 */
export const resolveTrust = Effect.fnUntraced(function* (
  context: Context.Context<never>,
  injected: ResolvedNetworkTrust | undefined,
  env: Readonly<Record<string, string | undefined>>,
) {
  if (injected !== undefined) return injected;
  const config = Context.getOption(context, ConfigService);
  if (Option.isNone(config)) return undefined;
  const globalConfig = yield* config.value.load;
  const plan = yield* Effect.try({
    try: () => resolveNetworkTrustPlan(globalConfig, env),
    catch: (cause) =>
      new HttpTrustError({
        message: cause instanceof Error ? cause.message : "Could not resolve network trust",
        urlOrigin: "unknown",
        kind: "missing-custom-ca",
        remediation:
          cause instanceof NetworkTrustResolutionError
            ? cause.remediation
            : "Check tls.ca.certs, LANDO_TLS_CA_CERTS, and proxy settings (HTTPS_PROXY / outboundProxy), then retry.",
        cause,
      }),
  });
  const loaded = yield* loadCaPems(plan.caCertPaths).pipe(
    mapFailures(
      (cause) =>
        new HttpTrustError({
          message: cause.message,
          urlOrigin: "unknown",
          kind: "missing-custom-ca",
          remediation: cause.remediation,
          cause,
        }),
    ),
  );
  return {
    proxy: plan.proxy,
    caPems: loaded.map((cert) => cert.pem),
    trustHost: plan.trustHost,
    ...(plan.redirects !== undefined && plan.redirects.allowPrivateHosts.length > 0
      ? { redirects: plan.redirects }
      : {}),
  };
});

/**
 * Optional injected trust for one fiber. Callers that already resolved trust
 * (setup preflight) provide it; otherwise the client resolves trust per request
 * from `ConfigService`. Absent means "not injected", not "trust nothing".
 */
export const NetworkTrust = Context.Reference<ResolvedNetworkTrust | undefined>(
  "@lando/http-client/NetworkTrust",
  { defaultValue: () => undefined },
);
