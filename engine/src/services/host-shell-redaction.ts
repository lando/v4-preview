import {
  type RedactionForProfileOptions,
  type RedactionServiceShape,
  createPayloadValues,
  createStandaloneRedactor,
} from "@lando/redaction/service";
import type { Redactor, TieredRedactionValues } from "@lando/sdk/secrets";
import { Effect, Option } from "effect";

export type HostShellEnvironments = Required<Pick<RedactionForProfileOptions, "hostEnv" | "declaredEnv">>;

export interface HostShellLineRedaction {
  readonly redactorFor: (
    resolved: ReadonlyArray<string>,
    environments?: HostShellEnvironments,
  ) => Effect.Effect<Redactor>;
  readonly payloadValuesFor: (
    resolved: ReadonlyArray<string>,
    environments: HostShellEnvironments,
  ) => Effect.Effect<() => TieredRedactionValues>;
  readonly register: (value: string) => Effect.Effect<void>;
}

export const makeHostShellLineRedaction = (
  service: Option.Option<RedactionServiceShape>,
  session: HostShellEnvironments,
): HostShellLineRedaction => ({
  redactorFor: (resolved, environments = session) => {
    const options = { ...environments, authoritativeTokens: resolved };
    return Option.isNone(service)
      ? Effect.succeed(createStandaloneRedactor("secrets", options))
      : service.value.forProfile("secrets", options);
  },
  payloadValuesFor: (resolved, environments) =>
    Option.isNone(service)
      ? Effect.succeed(createPayloadValues(resolved, environments))
      : service.value.payloadValues({ ...environments, authoritativeTokens: resolved }),
  register: (value) => (Option.isNone(service) ? Effect.void : service.value.registerValues([value])),
});
