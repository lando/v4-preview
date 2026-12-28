import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import { Effect } from "effect";

export const resolveScanRedactor = Effect.gen(function* () {
  const redaction = yield* Effect.serviceOption(RedactionService);
  if (redaction._tag === "None") return createStandaloneRedactor("secrets", { hostEnv: { ...process.env } });
  return yield* redaction.value.forProfile("secrets", { hostEnv: { ...process.env } });
});
