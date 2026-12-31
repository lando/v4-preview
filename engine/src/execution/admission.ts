import type { ExecutionPolicyError, ExecutionSessionClosedError } from "@lando/sdk/errors";
import { Context, type Effect } from "effect";

/**
 * Private invocation state, never a retained service. A receiver needs the caller's
 * live decision, not a snapshot of grants taken when the app was opened.
 * No session installs this until admission is implemented at the receivers.
 */
interface InvocationAdmission {
  readonly authorizeSecret: (
    reference: string,
  ) => Effect.Effect<void, ExecutionPolicyError | ExecutionSessionClosedError>;
}

export const ExecutionAdmission = Context.Reference<InvocationAdmission | undefined>(
  "@lando/engine/ExecutionAdmission",
  { defaultValue: () => undefined },
);
