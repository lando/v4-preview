import { expect, test } from "bun:test";
import { Effect } from "effect";
import { isUnattendedRun } from "../../src/cli/unattended-run";
import { CliInvocation, processInvocationContext } from "../../src/runtime/invocation-context";

const unattended = (input: unknown, env: NodeJS.ProcessEnv = {}) =>
  Effect.runPromise(
    isUnattendedRun(input).pipe(Effect.provideService(CliInvocation, { ...processInvocationContext(), env })),
  );

test.each([
  { run: "a terminal run", input: { hostIo: "cli" }, env: {}, expected: false },
  { run: "json output", input: { hostIo: "cli", flags: { format: "json" } }, env: {}, expected: true },
  { run: "CI", input: { hostIo: "cli" }, env: { CI: "true" }, expected: true },
  // MCP asks through elicitation, so its machine output and a CI variable do not rule a person out.
  { run: "another host", input: { flags: { format: "json" } }, env: { CI: "true" }, expected: false },
])("$run is unattended: $expected", async ({ input, env, expected }) => {
  expect(await unattended(input, env)).toBe(expected);
});
