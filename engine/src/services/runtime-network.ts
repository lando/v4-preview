import { loadCaPems } from "@lando/http-client/network-trust";
import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  NetworkTrustResolutionError,
  hasConfiguredProxy,
  resolveNetworkTrustPlan,
} from "@lando/sdk/network-trust";
import type { ConfigService, RuntimeNetworkSettingsShape } from "@lando/sdk/services";
import { type Context, Effect, Result } from "effect";
import { trustEnvironment } from "./config.ts";

const caError = (cause: { readonly message: string; readonly remediation: string }) =>
  new ProviderUnavailableError({
    providerId: "lando",
    operation: "setup",
    message: cause.message,
    remediation: cause.remediation,
    cause,
  });

/**
 * The network settings from Lando config that a Lando-managed runtime applies, or undefined when it
 * sets none. The shell's proxy variables are left out on purpose: the runtime inherits them when it
 * launches, and reading them here would relaunch it whenever two shells differ.
 */
export const resolveRuntimeNetworkSettings = Effect.fnUntraced(function* (
  config: Context.Service.Shape<typeof ConfigService>,
  env: Readonly<Record<string, string | undefined>>,
): Effect.fn.Return<RuntimeNetworkSettingsShape | undefined> {
  const outboundProxy = yield* config.get("outboundProxy");
  const tls = yield* config.get("tls");
  const registryMirrors = yield* config.get("registryMirrors");
  const { LANDO_TLS_CA_CERTS } = yield* trustEnvironment(env);
  const plan = Result.try({
    try: () => resolveNetworkTrustPlan({ outboundProxy, tls }, { LANDO_TLS_CA_CERTS }),
    catch: (cause) => {
      if (cause instanceof NetworkTrustResolutionError) return cause;
      throw cause;
    },
  });
  const proxy = hasConfiguredProxy(outboundProxy)
    ? resolveNetworkTrustPlan({ outboundProxy }, {}).proxy
    : undefined;
  const ca: RuntimeNetworkSettingsShape["ca"] = Result.isFailure(plan)
    ? { trustHost: true, certificates: Effect.fail(caError(plan.failure)) }
    : plan.success.caCertPaths.length === 0
      ? undefined
      : {
          trustHost: plan.success.trustHost,
          certificates: loadCaPems(plan.success.caCertPaths).pipe(
            Effect.map((loaded) => loaded.map(({ pem }) => pem)),
            mapFailures(caError),
          ),
        };
  const mirrors =
    registryMirrors === undefined || Object.keys(registryMirrors).length === 0 ? undefined : registryMirrors;
  if (proxy === undefined && ca === undefined && mirrors === undefined) return undefined;
  return {
    ...(proxy === undefined ? {} : { proxy }),
    ...(ca === undefined ? {} : { ca }),
    ...(mirrors === undefined ? {} : { registryMirrors: mirrors }),
  };
});
