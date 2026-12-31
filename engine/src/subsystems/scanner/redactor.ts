import {
  RedactionService,
  collectHostSecretEnvValues,
  createStandaloneRedactor,
} from "@lando/redaction/service";
import { Effect } from "effect";
import { resolveScopedHostEnv } from "../../services/host-execution-context.ts";

export const resolveScanRedactor = Effect.gen(function* () {
  const redaction = yield* Effect.serviceOption(RedactionService);
  // Assign ids with the same masks as CLI output, including in embedded
  // invocations, without losing the host process's existing masks.
  const options = {
    hostEnv: yield* resolveScopedHostEnv(),
    redactionTokens: collectHostSecretEnvValues(process.env),
  };
  if (redaction._tag === "None") return createStandaloneRedactor("secrets", options);
  return yield* redaction.value.forProfile("secrets", options);
});
