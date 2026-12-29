import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoRuntime, openLandoRuntime } from "@lando/core";
import { AbsolutePath } from "@lando/core/schema";
import { holdExclusiveLandoUse } from "@lando/state-store/in-use-lock";
import { Effect, Layer } from "effect";

const withRuntimeRoot = async (check: (root: AbsolutePath) => Promise<void>): Promise<void> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-runtime-in-use-")));
  try {
    await check(AbsolutePath.make(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test.each([
  [
    "makeLandoRuntime",
    (root: AbsolutePath) =>
      Layer.build(
        makeLandoRuntime({
          bootstrap: "minimal",
          config: { userDataRoot: root },
        }),
      ).pipe(Effect.asVoid),
  ],
  [
    "openLandoRuntime",
    (root: AbsolutePath) =>
      openLandoRuntime({
        bootstrap: "minimal",
        config: { userDataRoot: root },
      }).pipe(Effect.asVoid),
  ],
] as const)("%s blocks uninstall until its scope closes", async (_, open) => {
  await withRuntimeRoot(async (root) => {
    const tryUninstall = Effect.scoped(holdExclusiveLandoUse(root));
    const refusal = await Effect.runPromise(
      Effect.gen(function* () {
        yield* open(root);
        return yield* Effect.result(tryUninstall);
      }).pipe(Effect.scoped),
    );
    expect(refusal).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "LandoInUseError", reason: "command-running" },
    });
    await Effect.runPromise(tryUninstall);
  });
});

test("bootstrap none opens both public runtime forms during uninstall", async () => {
  await withRuntimeRoot(async (root) => {
    const options = { bootstrap: "none", config: { userDataRoot: root } } as const;
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* holdExclusiveLandoUse(root);
        yield* Layer.build(makeLandoRuntime(options));
        yield* openLandoRuntime(options);
      }).pipe(Effect.scoped),
    );
  });
});
