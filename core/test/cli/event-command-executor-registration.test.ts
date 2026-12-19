import { expect, test } from "bun:test";
import { RedactionService, createStandaloneRedactor, makeRedactionService } from "@lando/redaction/service";
import { RENDERER_CAPABILITIES_NONE } from "@lando/sdk/renderer";
import { Renderer } from "@lando/sdk/services";
import { Context, Effect, Schema } from "effect";
import { builtInEntryForSpec } from "../../src/cli/built-in-command-registry.ts";
import { makeEventCommandExecutor } from "../../src/cli/event-command-executor.ts";
import type { LandoCommandSpec } from "../../src/cli/spec/command-spec.ts";

test.each(["service", "standalone"] as const)(
  "event command registration protects retained output with %s redaction",
  async (mode) => {
    // Given
    const output: string[] = [];
    const secret = `executor-registration-${mode}`;
    const write = (body: string | Uint8Array) =>
      Effect.sync(() => {
        output.push(typeof body === "string" ? body : new TextDecoder().decode(body));
      });
    const renderer = {
      id: "plain",
      capabilities: RENDERER_CAPABILITIES_NONE,
      message: { info: write, warn: write, error: write },
      output: { stdout: write, stderr: write, document: () => Effect.void },
    } satisfies Context.Service.Shape<typeof Renderer>;
    const service = makeRedactionService();
    const delegated: string[] = [];
    const base = Context.make(Context.Service<unknown>("test/runtime"), {}).pipe(
      Context.add(Renderer, renderer),
    );
    const context =
      mode === "service"
        ? Context.add(base, RedactionService, {
            ...service,
            registerValues: Effect.fnUntraced(function* (values) {
              delegated.push(...values);
              yield* service.registerValues(values);
            }),
          })
        : base;
    const spec = {
      id: "meta:test:registration",
      summary: "Register a resolved secret.",
      namespace: "meta",
      bootstrap: "none",
      resultSchema: Schema.Void,
      run: Effect.fnUntraced(function* () {
        const redaction = yield* RedactionService;
        yield* redaction.registerValues([secret]);
        yield* (yield* Renderer).output.stdout(secret);
      }),
    } satisfies LandoCommandSpec;
    // When
    await Effect.runPromise(
      makeEventCommandExecutor(context, [builtInEntryForSpec(spec)]).run({
        command: spec.id,
        flags: {},
        args: {},
        argv: [],
        cwd: process.cwd(),
      }),
    );
    // Then
    expect(output).toEqual(["[redacted]"]);
    expect(delegated).toEqual(mode === "service" ? [secret] : []);
    expect(createStandaloneRedactor("secrets").redactString(secret)).toBe(secret);
    if (mode === "service") {
      expect((await Effect.runPromise(service.forProfile("secrets"))).redactString(secret)).toBe(
        "[redacted]",
      );
    }
  },
);
