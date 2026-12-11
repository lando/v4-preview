import { RedactionService } from "@lando/redaction/service";
import { Effect } from "effect";
import { CliInvocation, type CliInvocationContext } from "../runtime/invocation-context";
import { type ToolingMetadataStatus, toolingMetadataNotice } from "./tooling-cache-status";

export const helpRedactor = Effect.gen(function* () {
  const service = yield* RedactionService;
  return yield* service.forProfile("secrets", { sourceEnv: (yield* CliInvocation).env });
}).pipe(Effect.provide(RedactionService.layer));

export const redactHelpText = (
  text: string,
  context?: CliInvocationContext,
  metadata?: ToolingMetadataStatus,
): Promise<string> => {
  const effect = Effect.map(helpRedactor, (redactor) =>
    [
      redactor.redactString(text),
      ...(metadata === undefined ? [] : toolingMetadataNotice(metadata, redactor.redactString)),
    ].join("\n"),
  );
  return Effect.runPromise(
    context === undefined ? effect : effect.pipe(Effect.provideService(CliInvocation, context)),
  );
};
