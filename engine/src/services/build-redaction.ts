import { collectProxyUrls } from "@lando/redaction/plan-values";
import {
  RedactionService,
  collectProxyCredentialValues,
  createPayloadValues,
  createStandaloneRedactor,
} from "@lando/redaction/service";
import type { NetworkTrustPlan } from "@lando/sdk/network-trust";
import type { AppPlanBase } from "@lando/sdk/schema";
import {
  type Redactor,
  type TieredRedactionValues,
  isPublicDefaultCredential,
  isUsableExactRedactionValue,
} from "@lando/sdk/secrets";
import { Effect, Option } from "effect";

import { advisoryAppSteps, appSteps } from "./build-app-plan.ts";
import { resolveScopedHostEnv } from "./host-execution-context.ts";
import { registerPlanRedaction } from "./plan-redaction.ts";

export interface BuildRedaction {
  readonly redactor: Redactor;
  /** Live value getter, so registrations made after the build starts still apply. */
  readonly payloadValues: () => TieredRedactionValues;
}

export const registerBuildRedaction = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  /** The proxy this operation's image builds use; no plan value carries it. */
  buildProxy?: NetworkTrustPlan["proxy"],
): Effect.fn.Return<BuildRedaction> {
  const extraEnvironments: ReadonlyArray<Readonly<Record<string, string | undefined>>> = [
    ...Object.values(plan.services).flatMap((service) =>
      service.artifact?.kind === "build" && service.artifact.args !== undefined
        ? [service.artifact.args]
        : [],
    ),
    ...[...appSteps(plan), ...advisoryAppSteps(plan)].flatMap(({ command }) =>
      command.env === undefined ? [] : [command.env],
    ),
  ];
  const values = yield* registerPlanRedaction(plan, extraEnvironments);
  const hostEnv = (yield* resolveScopedHostEnv()) ?? process.env;
  const proxyUrls = [
    ...collectProxyUrls(hostEnv),
    ...[buildProxy?.http, buildProxy?.https].filter((url) => url !== undefined),
  ];
  const options = {
    hostEnv,
    redactionTokens: values.substring,
    wholeTokenValues: values.wholeToken,
    proxyUrls,
  };
  const redaction = yield* Effect.serviceOption(RedactionService);
  if (Option.isSome(redaction)) {
    // The registry's own error redaction reads registered values, not this profile's options.
    // Reject unusable values so registering a proxy credential cannot blank every string.
    yield* redaction.value.registerValues(
      collectProxyCredentialValues(proxyUrls).filter(
        (value) => isUsableExactRedactionValue(value) && !isPublicDefaultCredential(value),
      ),
    );
    return {
      redactor: yield* redaction.value.forProfile("secrets", options),
      payloadValues: yield* redaction.value.payloadValues(options),
    };
  }
  return {
    redactor: createStandaloneRedactor("secrets", options),
    payloadValues: createPayloadValues([], options),
  };
});
