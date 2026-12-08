import { Schema } from "effect";

// Desktop notification render event + invocation correlation.

/**
 * Correlation ids shared across one command invocation's lifecycle triplet
 * (`cli-<id>-init` / `-run` / `-error`). The outer, notification-eligible
 * invocation has no `parentInvocationId`.
 */
export const CommandInvocationCorrelation = Schema.Struct({
  invocationId: Schema.String.annotate({
    description: "ULID unique to this command invocation (outer or nested).",
  }),
  parentInvocationId: Schema.optional(Schema.String).annotate({
    description: "ULID of the enclosing invocation; absent for the outer user/embedding-host invocation.",
  }),
});
export type CommandInvocationCorrelation = typeof CommandInvocationCorrelation.Type;

/**
 * Foreground desktop-notification request. Publishers redact title/body before
 * publish; the renderer sanitizes again before `triggerNotification`.
 */
export const NotifyDesktopEvent = Schema.TaggedStruct("notify.desktop", {
  title: Schema.String.pipe(
    Schema.check(Schema.isMinLength(1)),
    Schema.check(Schema.isMaxLength(256)),
  ).annotate({
    description: "Notification title (1..256 chars after schema decode).",
  }),
  body: Schema.optional(Schema.String.pipe(Schema.check(Schema.isMaxLength(4096)))).annotate({
    description: "Optional notification body (up to 4096 chars).",
  }),
  urgency: Schema.optional(Schema.Literals(["info", "success", "failure"])).annotate({
    description: "Optional urgency hint for presentation consumers.",
  }),
}).annotate({
  description:
    "Request to show a desktop notification. Publishers redact the title and body before publishing. Delivery depends on the renderer's notification support.",
});
export type NotifyDesktopEvent = typeof NotifyDesktopEvent.Type;
