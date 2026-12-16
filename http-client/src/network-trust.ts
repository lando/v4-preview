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
  type NetworkTrustPlan,
  type ResolvedNetworkTrust,
  resolveNetworkTrustPlan,
} from "@lando/sdk/network-trust";
import type { NetworkConfig, ServiceConfig } from "@lando/sdk/schema";
import { ConfigService } from "@lando/sdk/services";
import { Context, Effect, Option, Schema } from "effect";

export type { IpAddressClass, ResolvedNetworkTrust } from "@lando/sdk/network-trust";
export {
  NetworkTrustResolutionError,
  classifyIpLiteral,
  fetchInitForNetwork,
  isLexicalLoopbackHost,
  shouldBypassProxy,
} from "@lando/sdk/network-trust";
export { resolveNetworkTrustPlan };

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
              "Point network.ca.certs or LANDO_NETWORK_CA_CERTS at readable host CA files, or fix the Landofile security.ca path.",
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
                    "Point network.ca.certs or LANDO_NETWORK_CA_CERTS at PEM files with at least one -----BEGIN CERTIFICATE----- block (convert DER with `openssl x509 -inform der -in <file> -out <file>.pem`), or fix the Landofile security.ca path.",
                }),
              ),
        ),
      ),
    ),
    { concurrency: "unbounded" },
  );

interface ServiceNetworkInjectInput {
  readonly network?: NetworkConfig | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly security?: ServiceConfig["security"] | undefined;
  readonly plan?: NetworkTrustPlan | undefined;
}

interface ResolvedServiceNetworkInject {
  readonly injectCa: boolean;
  readonly injectProxy: boolean;
  readonly caPaths: ReadonlyArray<string>;
  readonly landofileCaPaths: NonNullable<ServiceConfig["security"]>["ca"];
  readonly proxy: NetworkTrustPlan["proxy"];
}

export const resolveServiceNetworkInject = (
  input: ServiceNetworkInjectInput,
): ResolvedServiceNetworkInject => {
  const plan = input.plan ?? resolveNetworkTrustPlan({ network: input.network }, input.env);
  const injectCa = input.security?.inheritNetworkCa ?? input.network?.ca?.injectIntoServices ?? true;
  const injectProxy =
    input.security?.inheritNetworkProxy ?? input.network?.proxy?.injectIntoServices ?? false;
  return {
    injectCa,
    injectProxy,
    caPaths: injectCa ? plan.caCertPaths : [],
    landofileCaPaths: input.security?.ca ?? [],
    proxy: plan.proxy,
  };
};

/**
 * Supplies the host default CA roots (PEM strings) that `fetchInitForNetwork`
 * merges in when `network.ca.trustHost` is enabled. Injected so the pure SDK
 * resolver never reads `node:tls`, and so tests can pass deterministic roots.
 */
export type SystemCaProvider = () => ReadonlyArray<string>;

/**
 * Reads the runtime's default CA store once and caches it. On Windows, Bun's
 * default store omits roots installed in the Windows certificate store (such as
 * mkcert's local root), so include the system store explicitly.
 */
export const defaultSystemCaPems: SystemCaProvider = (() => {
  let cached: ReadonlyArray<string> | undefined;
  return () => {
    if (cached !== undefined) return cached;
    const tlsWithDefault = tls as typeof tls & {
      getCACertificates?: (type?: "default" | "system") => ReadonlyArray<string>;
    };
    const defaults =
      typeof tlsWithDefault.getCACertificates === "function"
        ? [...tlsWithDefault.getCACertificates("default")]
        : [...tls.rootCertificates];
    cached =
      process.platform === "win32" && typeof tlsWithDefault.getCACertificates === "function"
        ? [...new Set([...defaults, ...tlsWithDefault.getCACertificates("system")])]
        : defaults;
    return cached;
  };
})();

/** Bun needs Windows host roots passed as explicit TLS CAs, even for bare fetch. */
export const withWindowsHostTrust = (
  trust: ResolvedNetworkTrust | undefined,
  hostCaPems: ReadonlyArray<string>,
  platform: string = process.platform,
): ResolvedNetworkTrust | undefined => {
  if (platform !== "win32" || trust?.trustHost === false || hostCaPems.length === 0) return trust;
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
    try: () => resolveNetworkTrustPlan({ network: globalConfig.network }, env),
    catch: (cause) =>
      new HttpTrustError({
        message: cause instanceof Error ? cause.message : "Could not resolve network trust",
        urlOrigin: "unknown",
        kind: "missing-custom-ca",
        remediation:
          "Check network.ca.certs, LANDO_NETWORK_CA_CERTS, and proxy trust settings (HTTPS_PROXY / network.proxy), then retry.",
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
