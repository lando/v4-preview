import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import { RENDERER_CAPABILITIES_NONE } from "@lando/sdk/renderer";
import { AbsolutePath, AppId, type AppPlan } from "@lando/sdk/schema";
import { Renderer, ShellRunner } from "@lando/sdk/services";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Context, Effect, Layer } from "effect";
import { makeEventCommandExecutor } from "../../src/cli/event-command-executor";
import { approvedScriptFixtureLayer } from "../_support/project-approval.ts";
import { environmentResolverLayer } from "../_support/value-contracts";

test("event script maps preserve sparse identity and false without requiring a planner or provider", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-event-script-input-"));
  try {
    await mkdir(join(root, ".lando/scripts"), { recursive: true });
    await writeFile(
      join(root, ".lando/scripts/inspect.bun.sh"),
      '# ---\n# flags:\n#   loud:\n#     boolean: true\n#     default: true\n# args:\n#   first:\n#   second:\n# ---\necho "$LANDO_INPUT"\n',
    );
    const plan: AppPlan = makeAppPlanFixture({
      id: AppId.make("event-script"),
      name: "event-script",
      slug: "event-script",
      root: AbsolutePath.make(root),
      services: {},
    });
    const layer = Layer.mergeAll(
      approvedScriptFixtureLayer(root),
      BunProcessRunner.layer,
      Layer.succeed(ShellRunner, {
        exec: () => Effect.die("Unexpected shell execution"),
        run: () => Effect.die("Unexpected shell execution"),
        interactive: () => Effect.die("Unexpected interactive shell"),
        runScript: (_path, options) =>
          Effect.succeed({ exitCode: 0, stdout: options?.env?.LANDO_INPUT ?? "", stderr: "" }),
      }),
      PrivateFileAccessService.layer,
      environmentResolverLayer(),
      Layer.succeed(
        Renderer,
        Renderer.of({
          id: "silent",
          capabilities: RENDERER_CAPABILITIES_NONE,
          message: { info: () => Effect.void, warn: () => Effect.void, error: () => Effect.void },
          output: { stdout: () => Effect.void, stderr: () => Effect.void, document: () => Effect.void },
        }),
      ),
    );
    // When
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* Layer.build(layer);
          return yield* makeEventCommandExecutor(Context.makeUnsafe<unknown>(runtime.mapUnsafe)).run({
            command: "app:inspect",
            flags: { loud: false },
            args: { second: "later" },
            argv: [],
            cwd: root,
            plan,
          });
        }),
      ),
    );
    // Then
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ flags: { loud: false }, args: { second: "later" } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
