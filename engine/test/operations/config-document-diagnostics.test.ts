import { expect, test } from "bun:test";
import { MessageWarnEvent } from "@lando/sdk/events";
import { type ValidationIssue, validationIssue } from "@lando/sdk/schema";
import { EventService } from "@lando/sdk/services";
import { DateTime, Effect, Result } from "effect";
import { configYamlSyntax } from "../../src/config-write/document.ts";
import { runSetVerb, runUnsetVerb } from "../../src/config-write/verbs.ts";
import {
  CommandWarnings,
  MAX_COMMAND_WARNINGS,
  makeCommandWarnings,
} from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";

const io = {
  file: "/unused/config.yml",
  readText: Effect.succeed("port: 80\n"),
  syntax: configYamlSyntax,
  configCommand: "lando config",
  writeText: () => Effect.die("No-op/preview must not persist"),
};

/** One distinct warning per slot, so a document's capture bound drops exactly the overflow. */
const overflow = (label: string) =>
  Array.from({ length: MAX_COMMAND_WARNINGS + 1 }, (_, index) => `${label} ${index}`);

const warn = (body: string, context?: Readonly<Record<string, string>>) =>
  Effect.flatMap(EventService, (events) =>
    events.publish(MessageWarnEvent.make({ body, context, timestamp: DateTime.nowUnsafe() })),
  );

test.each(["set", "unset"] as const)(
  "%s does not conflate equal diagnostics from different sources",
  async (verb) => {
    // Given identical path/messages whose physical source changes in the candidate.
    const baseline: ValidationIssue = {
      ...validationIssue(["other"], "Invalid value"),
      source: { layer: "canonical", file: "/app/.lando.yml", path: ["other"] },
    };
    const candidate: ValidationIssue = {
      ...baseline,
      source: { layer: "local", file: "/app/.lando.local.yml", path: ["other"] },
    };
    const document = {
      ...io,
      key: "port",
      dryRun: true,
      decode: () => Result.fail([candidate]),
      decodeBaseline: () => Result.fail([baseline]),
    };
    // When a mutation produces that new source issue.
    const result = await Effect.runPromise(
      Effect.result(verb === "set" ? runSetVerb({ ...document, raw: "90" }) : runUnsetVerb(document)),
    );
    // Then the candidate is blocked rather than treated as a preexisting unrelated issue.
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) expect(result.failure.issues).toEqual([candidate]);
  },
);

test.each([true, false])(
  "only the selected interpretation emits diagnostics (accepted=%s)",
  async (accepted) => {
    // Given a decoder that emits a warning for every speculative interpretation and baseline.
    const warnings = makeCommandWarnings();
    const decode = (tree: unknown) =>
      Effect.gen(function* () {
        const port = typeof tree === "object" && tree !== null && "port" in tree ? tree.port : undefined;
        yield* warn(String(port), { kind: typeof port, port: String(port) });
        return port === 80 || (accepted && port === 90)
          ? Result.succeed(tree)
          : Result.fail([validationIssue(["port"], "Invalid port")]);
      });
    // When inference tries text, baseline, then number.
    const result = await Effect.runPromise(
      Effect.result(runSetVerb({ ...io, decode, key: "port", raw: "90", dryRun: true })).pipe(
        Effect.provideService(CommandWarnings, warnings),
        Effect.provide(Events.layerRuntime),
      ),
    );
    // Then failed candidates and baselines cannot leak warnings.
    expect(Result.isSuccess(result)).toBe(accepted);
    expect((await Effect.runPromise(warnings.list)).map((warning) => warning.context)).toEqual(
      accepted ? [{ kind: "number", port: "90" }] : [],
    );
  },
);

test("an unchanged set emits its selected warning once", async () => {
  // Given a valid no-op whose validator reports a warning.
  const warnings = makeCommandWarnings();
  // When the authored number remains unchanged.
  const result = await Effect.runPromise(
    runSetVerb({
      ...io,
      key: "port",
      raw: "80",
      type: "number",
      dryRun: false,
      decode: (tree) => warn("Selected", { selected: "true" }).pipe(Effect.as(Result.succeed(tree))),
    }).pipe(Effect.provideService(CommandWarnings, warnings), Effect.provide(Events.layerRuntime)),
  );
  // Then diagnostics survive the no-op without persistence.
  expect(result.changed).toBe(false);
  expect((await Effect.runPromise(warnings.list)).map((warning) => warning.context)).toEqual([
    { selected: "true" },
  ]);
});

test("a winning evaluation charges its own bound overflow to the invocation", async () => {
  // Given a document whose one winning evaluation overflows its capture bound
  const warnings = makeCommandWarnings();
  // When the verb persists that evaluation
  const result = await Effect.runPromise(
    runSetVerb({
      ...io,
      key: "port",
      raw: "90",
      type: "number",
      dryRun: true,
      decode: (tree) =>
        Effect.forEach(overflow("kept"), (body) => warn(body), { discard: true }).pipe(
          Effect.as(Result.succeed(tree)),
        ),
    }).pipe(Effect.provideService(CommandWarnings, warnings), Effect.provide(Events.layerRuntime)),
  );
  // Then the dropped warning is reported once, with the retained ones republished
  expect(result.changed).toBe(true);
  expect(await Effect.runPromise(warnings.omitted)).toBe(1);
  expect(await Effect.runPromise(warnings.list)).toHaveLength(MAX_COMMAND_WARNINGS);
});

test("a rejected candidate never charges its bound overflow to the invocation", async () => {
  // Given a decoder that overflows its capture for every rejected interpretation and the baseline
  const warnings = makeCommandWarnings();
  const decode = (tree: unknown) =>
    Effect.gen(function* () {
      const port = typeof tree === "object" && tree !== null && "port" in tree ? tree.port : undefined;
      yield* port === 90
        ? warn("selected", { port: "90" })
        : Effect.forEach(overflow(String(port)), (body) => warn(body), { discard: true });
      return port === 90 ? Result.succeed(tree) : Result.fail([validationIssue(["port"], "Invalid port")]);
    });
  // When the number interpretation wins after the text one and the baseline are rejected
  const result = await Effect.runPromise(
    Effect.result(runSetVerb({ ...io, decode, key: "port", raw: "90", dryRun: true })).pipe(
      Effect.provideService(CommandWarnings, warnings),
      Effect.provide(Events.layerRuntime),
    ),
  );
  // Then only the winner's warning reaches the invocation, and no drop is charged to it
  expect(Result.isSuccess(result)).toBe(true);
  expect(await Effect.runPromise(warnings.omitted)).toBe(0);
  expect((await Effect.runPromise(warnings.list)).map((warning) => warning.message)).toEqual(["selected"]);
});
