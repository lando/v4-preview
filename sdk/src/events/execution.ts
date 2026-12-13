import { Schema } from "effect";
import {
  ExecutionOperationMetadata,
  executionEnvironmentId,
  executionLabel,
  executionOperationId,
  executionOperationKind,
  executionOutcome,
  executionSessionId,
  executionTruncation,
} from "../execution/contracts.ts";
import { Timestamp } from "./_shared.ts";

const session = {
  scope: Schema.Literal("execution").annotate({ description: "Execution event scope." }),
  sessionId: executionSessionId,
  timestamp: Timestamp.annotate({ description: "UTC instant the event was emitted." }),
};
const operation = {
  ...session,
  operationId: executionOperationId,
  environmentId: Schema.optionalKey(executionEnvironmentId),
  metadata: ExecutionOperationMetadata.annotate({ description: "Nonsecret operation identity." }),
};
const policySummary = Schema.Struct({
  operations: Schema.Array(executionOperationKind)
    .check(Schema.isMaxLength(executionOperationKind.literals.length), Schema.isUnique())
    .annotate({ description: "Operation kinds admitted by the policy." }),
}).annotate({ description: "Admission summary without paths, credentials, or artifact grants." });

export const ExecutionSessionOpenedEvent = Schema.Struct({
  _tag: Schema.tag("execution-session-opened").annotate({
    description: "Session opened without acquiring an environment.",
  }),
  ...session,
  label: Schema.optionalKey(executionLabel),
  policy: policySummary,
});
export type ExecutionSessionOpenedEvent = typeof ExecutionSessionOpenedEvent.Type;

export const ExecutionOperationStartedEvent = Schema.Struct({
  _tag: Schema.tag("execution-operation-started").annotate({ description: "Invocation or process started." }),
  ...operation,
});
export type ExecutionOperationStartedEvent = typeof ExecutionOperationStartedEvent.Type;

export const ExecutionOperationFinishedEvent = Schema.Struct({
  _tag: Schema.tag("execution-operation-finished").annotate({
    description: "Terminal observation was recorded.",
  }),
  ...operation,
  outcome: executionOutcome,
  truncation: Schema.optionalKey(executionTruncation),
});
export type ExecutionOperationFinishedEvent = typeof ExecutionOperationFinishedEvent.Type;

export const ExecutionSessionClosingEvent = Schema.Struct({
  _tag: Schema.tag("execution-session-closing").annotate({
    description: "Session is closing, before cancellation and drain.",
  }),
  ...session,
});
export type ExecutionSessionClosingEvent = typeof ExecutionSessionClosingEvent.Type;

export const ExecutionSessionClosedEvent = Schema.Struct({
  _tag: Schema.tag("execution-session-closed").annotate({ description: "Session cleanup ended." }),
  ...session,
  cleanup: Schema.Literals(["complete", "incomplete"]).annotate({
    description: "Incomplete means a finalizer failed or was interrupted.",
  }),
});
export type ExecutionSessionClosedEvent = typeof ExecutionSessionClosedEvent.Type;

export const ExecutionEvent = Schema.Union([
  ExecutionSessionOpenedEvent,
  ExecutionOperationStartedEvent,
  ExecutionOperationFinishedEvent,
  ExecutionSessionClosingEvent,
  ExecutionSessionClosedEvent,
]);
export type ExecutionEvent = typeof ExecutionEvent.Type;
