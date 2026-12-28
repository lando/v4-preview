import { expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { authoringEvidence, measureAuthoring } from "../../src/cli/templates/authoring-evidence";
import {
  type AuthoringEvidence,
  CliInvocation,
  processInvocationContext,
} from "../../src/runtime/invocation-context";

test("authoring evidence is opt-in and leaves the result unchanged", async () => {
  const evidence: AuthoringEvidence[] = [];
  const operation = measureAuthoring("kit-payload", Effect.succeed("private-output-token"));
  expect(await Effect.runPromise(operation)).toBe("private-output-token");
  expect(evidence).toEqual([]);
  const result = await Effect.runPromise(
    operation.pipe(
      Effect.provideService(CliInvocation, {
        ...processInvocationContext(),
        observeAuthoring: (record) => evidence.push(record),
      }),
    ),
  );
  expect(result).toBe("private-output-token");
  expect(evidence).toEqual([
    { phase: "kit-payload", kind: "start" },
    { phase: "kit-payload", kind: "elapsed", elapsedMs: expect.any(Number) },
  ]);
  expect(JSON.stringify(evidence)).not.toContain(result);
});

test("an interrupted phase emits a start but never a misleading elapsed measurement", async () => {
  const evidence: AuthoringEvidence[] = [];
  const exit = await Effect.runPromiseExit(
    measureAuthoring("kit-materialization", Effect.never).pipe(
      Effect.timeout("20 millis"),
      Effect.provideService(CliInvocation, {
        ...processInvocationContext(),
        observeAuthoring: (record) => evidence.push(record),
      }),
    ),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  expect(evidence).toEqual([{ phase: "kit-materialization", kind: "start" }]);
});

test("payload evidence carries only kind and package count", async () => {
  const evidence: AuthoringEvidence[] = [];
  await Effect.runPromise(
    authoringEvidence({ phase: "kit-payload", kind: "payload", payload: "archive", count: 12 }).pipe(
      Effect.provideService(CliInvocation, {
        ...processInvocationContext(),
        observeAuthoring: (record) => evidence.push(record),
      }),
    ),
  );
  expect(evidence).toEqual([{ phase: "kit-payload", kind: "payload", payload: "archive", count: 12 }]);
});

test("a broken diagnostic observer cannot change a command result", async () => {
  const result = await Effect.runPromise(
    measureAuthoring("kit-materialization", Effect.succeed(42)).pipe(
      Effect.provideService(CliInvocation, {
        ...processInvocationContext(),
        observeAuthoring: () => {
          throw new Error("closed diagnostic pipe");
        },
      }),
    ),
  );
  expect(result).toBe(42);
});
