import { expect, onTestFinished, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbsolutePath, AppId } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Context, Effect } from "effect";
import { type AppHandleRuntimeServices, makeAppHandle } from "../../src/app/handle.ts";
import { makeAppLifecycle } from "../../src/app/lifecycle.ts";
import { type AppOperations, appOperations } from "../../src/app/operations.ts";
import { EnvFileReader } from "../../src/planner/env-file-reader.ts";
import { CurrentOperationScope, withFreshOperationScope } from "../../src/runtime/operation-scope.ts";

const plan = makeAppPlanFixture({
  id: AppId.make("handle-tooling-result"),
  name: "handle-tooling-result",
  slug: "handle-tooling-result",
  root: AbsolutePath.make("/handle-tooling-result"),
  services: {},
});

test("App.tooling keeps the services an implicit start brought up", async () => {
  const ops: AppOperations = {
    ...appOperations,
    runTooling: () =>
      Effect.succeed({
        tool: "install",
        service: "appserver",
        exitCode: 0,
        stdout: "installed\n",
        started: ["cache", "appserver"],
        redactionTokens: ["secret"],
      }),
  };
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const lifecycle = yield* makeAppLifecycle(yield* Effect.scope);
        const handle = makeAppHandle(
          { plan, root: plan.root, app: { kind: "user", id: plan.id, root: plan.root } },
          Context.makeUnsafe<AppHandleRuntimeServices>(new Map()),
          ops,
          lifecycle,
        );
        return yield* handle.tooling("install");
      }),
    ),
  );
  expect(result).toEqual({
    tool: "install",
    service: "appserver",
    exitCode: 0,
    stdout: "installed\n",
    started: ["cache", "appserver"],
  });
});

test("App.tooling reads env files in the calling operation, never from the handle's opening cache", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lando-tooling-scope-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "fixture.env");
  await writeFile(path, "fresh");
  const results = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const lifecycle = yield* makeAppLifecycle(yield* Effect.scope);
        const opening = yield* withFreshOperationScope(CurrentOperationScope);
        opening?.pipes.set(path, { location: path, text: "opening" });
        const handle = makeAppHandle(
          { plan, root: plan.root, app: { kind: "user", id: plan.id, root: plan.root } },
          Context.makeUnsafe<AppHandleRuntimeServices>(new Map()).pipe(
            Context.add(CurrentOperationScope, opening),
          ),
          {
            ...appOperations,
            runTooling: () =>
              Effect.gen(function* () {
                const read = yield* EnvFileReader;
                const { text } = yield* read(path).pipe(Effect.orDie);
                return { tool: "inspect", service: "appserver", exitCode: 0, stdout: text };
              }),
          },
          lifecycle,
        );
        const caller = yield* withFreshOperationScope(
          Effect.gen(function* () {
            (yield* CurrentOperationScope)?.pipes.set(path, { location: path, text: "caller" });
            return yield* handle.tooling("inspect");
          }),
        );
        return [caller.stdout, (yield* handle.tooling("inspect")).stdout];
      }),
    ),
  );
  expect(results).toEqual(["caller", "fresh"]);
});
