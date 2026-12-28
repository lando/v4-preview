import { RedactionService } from "@lando/redaction/service";
import type { AppPlanBase } from "@lando/sdk/schema";
import type { ContainerSecrets, RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Redacted } from "effect";
import { withOutputRegistration } from "../providers/output-policy.ts";
import { registerProviderOutput } from "../providers/output-redaction.ts";

export const outputRegisteredTestProvider = (
  provider: RuntimeProviderShape,
  plan?: AppPlanBase,
): RuntimeProviderShape =>
  withOutputRegistration(provider, (target, origin) =>
    registerProviderOutput({
      provider,
      origin,
      target: target.plan === undefined && plan?.id === target.app ? { ...target, plan } : target,
      appliedPlans: plan === undefined ? [] : [plan],
    }).pipe(Effect.provide(RedactionService.layer)),
  );

/** What a provider reads back from one container that got each of these values from a secret. */
export const containerHolding = (values: ReadonlyArray<string>): ReadonlyArray<ContainerSecrets> => {
  const environment = Object.fromEntries(
    values.map((value, index) => [`SUPPLIED_${index}`, Redacted.make(value)]),
  );
  return [
    {
      containerId: "held",
      service: "web",
      environment,
      secretVariables: Object.keys(environment),
      imageDefaults: [],
      files: [],
    },
  ];
};
