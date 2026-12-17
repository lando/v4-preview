import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { PathsService } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";

export const webReportFixture = async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando web #%-")));
  const cache = join(root, "cache");
  const paths = makeLandoPaths({ userCacheRoot: cache, userConfRoot: join(root, "conf") });
  const runtime = ManagedRuntime.make(
    Layer.merge(Layer.succeed(PathsService, paths), PrivateFileAccessService.layer),
  );
  return {
    root,
    cache,
    run: runtime.runPromise,
    [Symbol.asyncDispose]: async () => {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    },
  };
};

export const aged = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  TestClock.setTime(86_401_000).pipe(Effect.andThen(effect), Effect.provide(TestClock.layer()));
