import type { validateLandofileReplacement } from "@lando/landofile/service";
import { ComposeKeyRejectedError, NotImplementedError } from "@lando/sdk/errors";
import { REDACTED } from "@lando/sdk/secrets";
import { Context, type Effect } from "effect";

export const ReplacementPolicyDiagnostics = Context.Reference<"full" | "redacted">(
  "@lando/engine/ReplacementPolicyDiagnostics",
  { defaultValue: () => "full" },
);

/** These policy errors carry authored identifiers even in their structured fields and remediation. */
export const redactReplacementPolicyFailure = (
  error: Effect.Error<ReturnType<typeof validateLandofileReplacement>>,
) => {
  if (error instanceof NotImplementedError)
    return new NotImplementedError({
      commandId: error.commandId,
      message: "The supplied value uses a Landofile feature that is not supported.",
      remediation: "Use supported Landofile syntax in the value, then retry. The file was left unchanged.",
    });
  if (error instanceof ComposeKeyRejectedError)
    return new ComposeKeyRejectedError({
      source: REDACTED,
      keyPath: REDACTED,
      message: "The supplied value uses a Compose key that Lando does not support.",
      remediation: "Remove the unsupported Compose key, then retry. The file was left unchanged.",
    });
  return error;
};
