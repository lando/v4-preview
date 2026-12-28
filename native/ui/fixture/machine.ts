// Runs from a disposable directory with the checkout's SDK and pinned Effect.
import {
  encodeCommandResult,
  encodeStreamEventFrame,
  encodeStreamResultFrame,
  identityRedactor,
} from "@lando/sdk/command-result";
import { renderJsonLine, renderPlainLine, renderVerboseLine } from "@lando/sdk/renderer";
import { Cause, DateTime, Effect, Logger, References, Schema } from "effect";

const failure = {
  _tag: "StartError", message: "Failure", remediation: "Retry", reason: "test", service: "web", steps: ["go"],
};
const cases = [
  {
    command: "info",
    outcome: {
      _tag: "success",
      value: { name: "demo", ports: [80, 443], ready: true, redactionTokens: ["private-fixture"] },
    },
    output: {
      chunks: [
        { _tag: "stdout", chunk: "hello\n" },
        { _tag: "stderr", chunk: "✓", service: "web", source: "app" },
      ],
      truncated: true,
    },
    trace: { totalDurationMs: 2, spans: [], droppedSpans: 0 },
    warnings: [{ code: "DEMO", message: "Check.", remediation: "Retry.", context: { service: "web" } }],
    omitted: 2,
    droppedEventFrames: 1,
  },
  {
    command: "cli:unknown",
    outcome: {
      _tag: "failure",
      error: {
        _tag: "UnknownCommandError", message: "Unknown.", remediation: "Help.",
        commandToken: "bad", suggestions: ["help"],
      },
      additionalErrors: [],
    },
  },
  {
    command: "start",
    outcome: {
      _tag: "failure", error: failure, value: null,
      additionalErrors: [{ role: "cleanup", error: { ...failure, service: "db" } }],
      failureContext: { phase: "boot" },
    },
  },
  {
    command: "list",
    outcome: { _tag: "success", value: null },
    warnings: Array.from({ length: 101 }, (_, i) => ({ code: "W", message: String(i) })),
  },
  {
    command: "list",
    outcome: { _tag: "success", value: false },
    warnings: ["kept", "界".repeat(22000), "omitted"].map(message => ({ code: "W", message })),
  },
  {
    command: "cli:color-selection",
    outcome: {
      _tag: "failure",
      error: { _tag: "ColorSelectionError", message: "Invalid.", remediation: "Fix.", value: "bad", source: "flag" },
      additionalErrors: [],
    },
  },
] as const;

const lines = [];
for (const item of cases) {
  const options = { ...item, resultSchema: Schema.Unknown, redactor: identityRedactor };
  lines.push(Effect.runSync(encodeCommandResult(options)));
  lines.push(Effect.runSync(encodeStreamResultFrame(options)));
  lines.push(JSON.stringify(Effect.runSync(encodeCommandResult({ ...options, format: "yaml" }))));
}
lines.push(Effect.runSync(encodeStreamEventFrame({
  event: "test.progress", payload: "done\n", redactor: identityRedactor,
})));
const timestamp = DateTime.makeUnsafe("2025-01-03T14:28:57.508Z");
for (const event of [
  { _tag: "message.info", body: "Ready", timestamp },
  { _tag: "message.error", body: "Stopped", remediation: "Try again.", timestamp },
  { _tag: "message.warn", code: "WARN", body: "Check.", remediation: "Retry.", timestamp },
] as const) {
  lines.push(renderJsonLine(event), JSON.stringify(renderPlainLine(event)), JSON.stringify(renderVerboseLine(event)));
}
const date = new Date("2025-01-03T14:28:57.508Z");
lines.push(Logger.formatJson.log({
  date,
  cause: Cause.empty,
  fiber: {
    id: 7,
    getRef: ref => ref === References.CurrentLogAnnotations
      ? { count: 2, complete: true }
      : [["work", date.getTime() - 125]],
  },
  logLevel: "Info",
  message: "Done",
}));
process.stdout.write(lines.join("\n") + "\n");
