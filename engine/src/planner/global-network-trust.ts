import {
  NetworkTrustResolutionError,
  resolveNetworkTrustPlan,
  resolveServiceInherit,
} from "@lando/http-client/network-trust";
import { sha256Hex } from "@lando/sdk/digest";
import { LandofileValidationError, causeMessage } from "@lando/sdk/errors";
import type { GlobalConfig, LandofileShape } from "@lando/sdk/schema";
import { Effect } from "effect";
import { trustEnvironment } from "../services/config-observations.ts";
import { loadGlobalSecurityCas } from "../services/network-inject.ts";
import { serviceProxy } from "../services/service-proxy.ts";
import type { KnownEventSetResolution } from "./event-set.ts";

/**
 * The global network trust configuration and the CA certificates it names, which every service
 * plan of the app shares. The proxy is the one services take, addressed as a container has to. An
 * invalid configuration is reported against the Landofile being planned.
 */
export const planGlobalNetworkTrust = Effect.fnUntraced(function* (
  known: Pick<KnownEventSetResolution, "globalConfig" | "appRoot" | "landofilePath" | "placement">,
  /** Captured invocation environment, never ambient process.env. */
  invocationEnv: Readonly<Record<string, string | undefined>>,
) {
  const env = yield* trustEnvironment(invocationEnv);
  const configured = yield* Effect.try({
    try: () => resolveNetworkTrustPlan(known.globalConfig ?? {}, env),
    // Config decoding already checked the file, so only the environment variable can fail here.
    catch: (cause) => {
      const message = `Global network trust configuration is invalid: ${causeMessage(cause)}`;
      const path = ["tls", "ca", "certs"];
      return new LandofileValidationError({
        message,
        remediation:
          cause instanceof NetworkTrustResolutionError
            ? cause.remediation
            : "Correct tls.ca.certs in the global config or LANDO_TLS_CA_CERTS, then retry.",
        file: known.landofilePath,
        issues: [{ path, message, source: { layer: "env", variable: "LANDO_TLS_CA_CERTS", path } }],
      });
    },
  });
  const networkPlan = {
    ...configured,
    proxy: yield* serviceProxy(configured.proxy, known.placement.capabilities),
  };
  const globalCas = yield* loadGlobalSecurityCas(known.appRoot, networkPlan.caCertPaths);
  return { networkPlan, globalCas };
});

/**
 * The plan-cache input for resolved network trust: proxy endpoints digested
 * (they can carry credentials), CA digests, and what services inherit by default,
 * so an env-driven trust change invalidates cached plans.
 */
export const networkTrustCacheInput = (
  networkPlan: ReturnType<typeof resolveNetworkTrustPlan>,
  globalCas: ReadonlyArray<{ readonly digest: string }>,
  landofile: Pick<LandofileShape, "serviceDefaults">,
  globalConfig: Pick<GlobalConfig, "serviceDefaults"> | undefined,
) => ({
  proxyHttp: networkPlan.proxy.http === undefined ? null : sha256Hex(networkPlan.proxy.http),
  proxyHttps: networkPlan.proxy.https === undefined ? null : sha256Hex(networkPlan.proxy.https),
  noProxy: networkPlan.proxy.noProxy,
  caDigests: globalCas.map((ca) => ca.digest),
  inherit: resolveServiceInherit(landofile.serviceDefaults, globalConfig?.serviceDefaults),
});
