import { resolveNetworkTrustPlan } from "@lando/http-client/network-trust";
import { LandofileValidationError, causeMessage } from "@lando/sdk/errors";
import { validationIssue } from "@lando/sdk/schema";
import { Effect } from "effect";
import { loadGlobalSecurityCas } from "../services/network-inject.ts";

/**
 * The global network trust configuration and the CA certificates it names, which every service
 * plan of the app shares. An invalid configuration is reported against the Landofile being planned.
 */
export const planGlobalNetworkTrust = Effect.fnUntraced(function* (input: {
  readonly network: Parameters<typeof resolveNetworkTrustPlan>[0]["network"];
  /** Captured invocation environment; proxy/CA env vars resolve from here, never ambient process.env. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly appRoot: string;
  readonly landofilePath: string;
}) {
  const networkPlan = yield* Effect.try({
    try: () => resolveNetworkTrustPlan({ network: input.network }, input.env),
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
