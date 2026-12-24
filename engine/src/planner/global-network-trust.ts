import { resolveNetworkTrustPlan } from "@lando/http-client/network-trust";
import { sha256Hex } from "@lando/sdk/digest";
import { LandofileValidationError, causeMessage } from "@lando/sdk/errors";
import { validationIssue } from "@lando/sdk/schema";
import { Effect } from "effect";
import { trustEnvironment } from "../services/config.ts";
import { loadGlobalSecurityCas } from "../services/network-inject.ts";

/**
 * The global network trust configuration and the CA certificates it names, which every service
 * plan of the app shares. An invalid configuration is reported against the Landofile being planned.
 */
export const planGlobalNetworkTrust = Effect.fnUntraced(function* (input: {
  readonly network: Parameters<typeof resolveNetworkTrustPlan>[0]["network"];
  /** Captured invocation environment, never ambient process.env. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly appRoot: string;
  readonly landofilePath: string;
}) {
  const env = yield* trustEnvironment(input.env);
  const networkPlan = yield* Effect.try({
    try: () => resolveNetworkTrustPlan({ network: input.network }, env),
    catch: (cause) =>
      new LandofileValidationError({
        message: `Global network trust configuration is invalid: ${causeMessage(cause)}`,
        remediation: "Correct the global network trust configuration and retry planning.",
        file: input.landofilePath,
        issues: [
          validationIssue(
            ["network"],
            `Global network trust configuration is invalid: ${causeMessage(cause)}`,
          ),
        ],
      }),
  });
  const globalCas = yield* loadGlobalSecurityCas(input.appRoot, networkPlan.caCertPaths);
  return { networkPlan, globalCas };
});

/**
 * The plan-cache input for resolved network trust: proxy endpoints digested
 * (they can carry credentials), CA digests, and the inject flags, so an
 * env-driven trust change invalidates cached plans.
 */
export const networkTrustCacheInput = (
  networkPlan: ReturnType<typeof resolveNetworkTrustPlan>,
  globalCas: ReadonlyArray<{ readonly digest: string }>,
  network: Parameters<typeof resolveNetworkTrustPlan>[0]["network"],
) => ({
  proxyHttp: networkPlan.proxy.http === undefined ? null : sha256Hex(networkPlan.proxy.http),
  proxyHttps: networkPlan.proxy.https === undefined ? null : sha256Hex(networkPlan.proxy.https),
  noProxy: networkPlan.proxy.noProxy,
  caDigests: globalCas.map((ca) => ca.digest),
  proxyInjectIntoServices: network?.proxy?.injectIntoServices ?? false,
  caInjectIntoServices: network?.ca?.injectIntoServices ?? true,
});
