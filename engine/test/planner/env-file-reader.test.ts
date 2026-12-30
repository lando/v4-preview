import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLandofileFile } from "@lando/landofile/service";
import { Effect, Fiber, Layer, Result } from "effect";
import { TestClock } from "effect/testing";
import { EnvFileReader } from "../../src/planner/env-file-reader.ts";
import { resolveHostCode } from "../../src/planner/planned-host-code.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { captureCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";

let root = "";
let pipe = "";
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lando-env-file-reader-")));
  pipe = join(root, ".env");
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe.skipIf(process.platform === "win32")("an env file that is a named pipe", () => {
  beforeEach(async () => expect(await Bun.spawn(["mkfifo", pipe]).exited).toBe(0));

  test("says which file Lando waits for, and gives up when nothing writes it", async () => {
    const { value, warnings } = await Effect.runPromise(
      captureCommandWarnings(
        Effect.gen(function* () {
          const read = yield* Effect.flatMap(EnvFileReader, (reader) => Effect.result(reader(pipe))).pipe(
            Effect.forkChild,
          );
          let seconds = 0;
          while (read.pollUnsafe() === undefined) {
            // Lets the file calls finish, which the test clock doesn't move.
            yield* Effect.promise(() => Bun.sleep(5));
            yield* TestClock.adjust("1 second");
            seconds += 1;
          }
          return { seconds, result: yield* Fiber.join(read) };
        }),
      ).pipe(Effect.provide(TestClock.layer()), Effect.provide(Events.layerRuntime)),
    );
    expect(value.seconds).toBeGreaterThanOrEqual(60);
    expect(Result.getFailure(value.result)).toMatchObject({
      value: { message: expect.stringContaining("no program finished writing it within 60 seconds") },
    });
    expect(warnings).toMatchObject([{ code: "LANDO_ENV_FILE_WAITING", context: { file: pipe } }]);
  });

  test("is read once when `lando app:trust` resolves the project", async () => {
    const file = join(root, ".lando.yml");
    const service = "{ type: compose, image: alpine, home: false, env_file: .env }";
    await Bun.write(file, `name: demo\nservices:\n  web: ${service}\n  worker: ${service}\n`);
    // A second read would wait for a writer that is gone.
    const writer = Bun.spawn(["sh", "-c", 'echo "WEB=secret" > "$0"', pipe]);
    const { unresolved } = await Effect.runPromise(
      Effect.flatMap(loadLandofileFile(file), resolveHostCode).pipe(
        Effect.provide(
          Layer.mergeAll(PluginRegistryLayer.layer, BunFileSystem.layer, makeTestStateStore().layer),
        ),
        Effect.timeout("10 seconds"),
      ),
    ).finally(() => writer.kill());
    expect(unresolved).toBeUndefined();
  });
});
