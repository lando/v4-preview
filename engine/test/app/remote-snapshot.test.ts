import { expect, test } from "bun:test";
import { realpath } from "node:fs/promises";
import { AbsolutePath } from "@lando/sdk/schema";
import { Deferred, Effect, Fiber } from "effect";
import { makeRemoteSnapshot } from "../../src/app/remote-snapshot.ts";
import { resolveDesiredAppTargetAtRoot } from "../../src/landofile/app-resolution.ts";
import { appRemoteAdd, appRemoteList } from "../../src/operations/remote.ts";
import { layerDefault } from "../../src/services/landofile-live.ts";
import { makeExistingPlanHarness } from "../operations/existing-plan-purpose-support.ts";

test("a remote read started during an edit waits for the refreshed snapshot", async () => {
  const harness = await makeExistingPlanHarness({
    document: { name: "unused" },
    yaml: "name: editing\nservices:\n  web:\n    image: alpine\n",
  });
  try {
    const root = AbsolutePath.make(await realpath(harness.root));
    await Effect.runPromise(
      Effect.gen(function* () {
        const target = yield* resolveDesiredAppTargetAtRoot(root, "available", "existing");
        const snapshot = makeRemoteSnapshot(target);
        const list = snapshot.read((current) => appRemoteList({}, current));
        const release = yield* Deferred.make<void>();
        const add = appRemoteAdd({ cwd: root, name: "stage", config: { source: "test" } });
        const edit = yield* snapshot
          .edit(Deferred.await(release).pipe(Effect.andThen(add)))
          .pipe(Effect.forkChild({ startImmediately: true }));
        const read = yield* list.pipe(Effect.forkChild({ startImmediately: true }));
        expect(read.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(edit);
        expect((yield* Fiber.join(read)).map(({ name }) => name)).toEqual(["stage"]);
      }).pipe(Effect.provide(layerDefault), Effect.provide(harness.layer)),
    );
  } finally {
    await harness.cleanup();
  }
});
