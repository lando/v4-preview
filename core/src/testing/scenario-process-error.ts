import { createStandaloneRedactor } from "@lando/redaction/service";
import { Schema } from "effect";

const expectedReply = "Check the command and the expected reply.";
const failureDetails = {
  "input-closed": ["The CLI child's stdin is closed.", "Start a new CLI child with piped stdin."],
  "line-timeout": ["Timed out waiting for a matching stdout line.", expectedReply],
  "exited-before-match": ["CLI stdout closed before a matching line.", expectedReply],
  "exit-timeout": ["Timed out waiting for the CLI child to exit.", "Close stdin before waiting for exit."],
  "output-limit": ["Stdout capture limit reached before a matching line.", "Reduce the child's output."],
  "output-failed": [
    "Could not read the CLI child's output.",
    "Check the child process and its output pipes.",
  ],
} as const;

const TimeoutSnapshot = Schema.Struct({
  elapsedMs: Schema.Number,
  running: Schema.Boolean,
  stdout: Schema.String,
});

export class ScenarioProcessError extends Schema.TaggedError<ScenarioProcessError>()("ScenarioProcessError", {
  reason: Schema.Literals([
    "missing-binary",
    "spawn-failed",
    "input-closed",
    "line-timeout",
    "exited-before-match",
    "exit-timeout",
    "output-limit",
    "output-failed",
  ]),
  message: Schema.String,
  remediation: Schema.String,
  stderr: Schema.String,
  timeout: Schema.optionalKey(TimeoutSnapshot),
}) {}

type ScenarioProcessFailure = keyof typeof failureDetails;
type ScenarioProcessTimeout = Extract<ScenarioProcessFailure, "line-timeout" | "exit-timeout">;

export const processError = (
  reason: Exclude<ScenarioProcessFailure, ScenarioProcessTimeout>,
  stderr: string,
) => {
  const [message, remediation] = failureDetails[reason];
  return new ScenarioProcessError({ reason, message, remediation, stderr });
};

const diagnosticLimit = 4 * 1024;

export const timeoutError = (
  reason: ScenarioProcessTimeout,
  snapshot: typeof TimeoutSnapshot.Type & { readonly stderr: string },
  sourceEnv: Readonly<Record<string, string | undefined>>,
) => {
  const redactor = createStandaloneRedactor("secrets", { sourceEnv });
  const excerpt = (text: string) => {
    const safe = redactor.redactString(text);
    return safe.length > diagnosticLimit ? `${safe.slice(0, diagnosticLimit)}\n[excerpt truncated]` : safe;
  };
  const { elapsedMs, running } = snapshot;
  const stdout = excerpt(snapshot.stdout);
  const stderr = excerpt(snapshot.stderr);
  const [summary, remediation] = failureDetails[reason];
  return new ScenarioProcessError({
    reason,
    message: `${summary} Waited ${elapsedMs} ms; child is ${running ? "still running" : "no longer running"}.\nstdout: ${JSON.stringify(stdout)}\nstderr: ${JSON.stringify(stderr)}`,
    remediation,
    stderr,
    timeout: { elapsedMs, running, stdout },
  });
};
