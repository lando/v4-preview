import assert from "node:assert/strict";
import { join } from "node:path";
import { AppPlanCacheWriter } from "@lando/engine/cache/service";
import { Deferred, Effect, Exit, Layer, Result } from "effect";
import "../../src/runtime/bundled-plugins";
import { BuiltInCommandCatalog } from "../../src/cli/built-in-command-catalog-service";
import { dispatchMcpCommand } from "../../src/cli/commands/meta/mcp";
import { DEFAULT_CLI_OUTPUT_SELECTION } from "../../src/cli/invocation-selections";
import { processInvocationContext } from "../../src/runtime/invocation-context";
import { makeLandoGenerationRuntime } from "../../src/runtime/layer";

const context = processInvocationContext();
const runtime = Result.getOrThrow(
  makeLandoGenerationRuntime({ cwd: context.cwd, plugins: { policy: "bundled-only" } }, context),
);
const finished = Deferred.makeUnsafe<Exit.Exit<void>>();
const host = Layer.effectDiscard(
  Effect.gen(function* () {
    const writer = yield* AppPlanCacheWriter;
    const started = yield* Deferred.make<void>();
    yield* writer.submit(
      join(context.cwd, "plan.bin"),
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onExit((exit) => Deferred.succeed(finished, exit)),
      ),
    );
    yield* Deferred.await(started);
  }),
).pipe(Layer.provideMerge(runtime.host));

await dispatchMcpCommand({
  context,
  flags: {},
  commandRuntime: Layer.merge(runtime.host, BuiltInCommandCatalog.layerWith([])),
  sessionRuntime: Result.succeed({ ...runtime, host }),
  selections: { ...DEFAULT_CLI_OUTPUT_SELECTION, rendererMode: "plain", resultFormat: "text" },
  invocation: { commandId: "meta:mcp", argv: [], args: {}, flags: {}, cwd: context.cwd },
  formatError: ({ error }) => String(error),
});
assert.ok(Exit.hasInterrupts(Effect.runSync(Deferred.await(finished))));
