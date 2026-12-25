import {
  type RedactionServiceShape,
  createPayloadValues,
  createStandaloneRedactor,
} from "@lando/redaction/service";
import type { Redactor, TieredRedactionValues } from "@lando/sdk/secrets";
import { Effect, Option } from "effect";

export interface HostShellLineRedaction {
  readonly redactorFor: (
    resolved: ReadonlyArray<string>,
    env?: Readonly<Record<string, string | undefined>>,
  ) => Effect.Effect<Redactor>;
  readonly payloadValuesFor: (
    resolved: ReadonlyArray<string>,
    env: Readonly<Record<string, string>>,
  ) => Effect.Effect<() => TieredRedactionValues>;
  readonly register: (value: string) => Effect.Effect<void>;
}

export const makeHostShellLineRedaction = (
  service: Option.Option<RedactionServiceShape>,
  sourceEnv: Readonly<Record<string, string | undefined>>,
): HostShellLineRedaction => ({
  redactorFor: (resolved, env = sourceEnv) => {
    const options = { sourceEnv: env, authoritativeTokens: resolved };
    return Option.isNone(service)
      ? Effect.succeed(createStandaloneRedactor("secrets", options))
      : service.value.forProfile("secrets", options);
  },
  payloadValuesFor: (resolved, env) =>
    Option.isNone(service)
      ? Effect.succeed(createPayloadValues(resolved, { sourceEnv: env }))
      : service.value.payloadValues({ sourceEnv: env, authoritativeTokens: resolved }),
  register: (value) => (Option.isNone(service) ? Effect.void : service.value.registerValues([value])),
});
