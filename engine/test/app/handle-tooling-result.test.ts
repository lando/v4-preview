import { expect, test } from "bun:test";
import { AbsolutePath, AppId } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Context, DateTime, Effect } from "effect";
import { type AppHandleRuntimeServices, makeAppHandle } from "../../src/app/handle.ts";
import { makeAppLifecycle } from "../../src/app/lifecycle.ts";
import { type AppOperations, appOperations } from "../../src/app/operations.ts";

const plan = makeAppPlanFixture({
  id: AppId.make("handle-tooling-result"),
  name: "handle-tooling-result",
  slug: "handle-tooling-result",
  root: AbsolutePath.make("/handle-tooling-result"),
  services: {},
  metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 },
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
